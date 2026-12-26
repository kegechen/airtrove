package lanserve

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPrefetchResumeRedirectSecurityAndStatus(t *testing.T) {
	cacheDir := t.TempDir()
	// Pre-create an orphan temp file to confirm startup cleanup removes it
	orphan := filepath.Join(cacheDir, "stale.123.prefetch.tmp")
	_ = os.WriteFile(orphan, []byte("stale"), 0o644)

	srv, err := New(Config{
		LanURL:        "http://192.168.10.10:18920",
		CacheDir:      cacheDir,
		CacheMaxBytes: 1024 * 1024,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("expected orphan temp file to be cleaned up on startup")
	}

	srv.prefetch.allowLoopback = true
	srv.prefetch.minDiskFree = 0
	srv.prefetch.cdnClient = srv.prefetch.buildCDNClient()

	payload := []byte(strings.Repeat("ABCDEFGHIJ", 100)) // 1000 bytes
	var cdnCalls atomic.Int32
	var gotCookieOnSecond atomic.Bool

	// Simulate CDN that disconnects after 400 bytes on first call, then serves Range 400..999 on retry
	cdnSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		call := cdnCalls.Add(1)
		if call == 1 {
			w.Header().Set("Content-Length", "1000")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload[:400])
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			// Drop connection mid-stream by hijacking
			if hj, ok := w.(http.Hijacker); ok {
				conn, _, _ := hj.Hijack()
				if conn != nil {
					_ = conn.Close()
				}
			}
			return
		}
		if r.Header.Get("Cookie") == "quark-secret=1" {
			gotCookieOnSecond.Store(true)
		}
		if r.Header.Get("Range") != "bytes=400-" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Range", "bytes 400-999/1000")
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(payload[400:])
	}))
	defer cdnSrv.Close()

	var linkCalls atomic.Int32
	var sawDPoP atomic.Bool
	linkSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		linkCalls.Add(1)
		if r.Header.Get("DPoP") == "test-dpop-proof" {
			sawDPoP.Store(true)
		}
		_ = json.NewEncoder(w).Encode(prefetchLinkResponse{
			URL:                  cdnSrv.URL + "/video.mp4?token=secret",
			Headers:              map[string]string{"Cookie": "quark-secret=1"},
			AllowedHeaderDomains: []string{"127.0.0.1"},
			SizeBytes:            int64(len(payload)),
		})
	}))
	defer linkSrv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	srv.prefetch.startWorkers(ctx)
	defer func() {
		cancel()
		srv.prefetch.waitWorkers()
	}()

	srv.RegisterSession("dl-1:key-1", SessionAuth{
		LinkURL: linkSrv.URL,
		SignPOST: func(string) (http.Header, error) {
			h := http.Header{}
			h.Set("DPoP", "test-dpop-proof")
			return h, nil
		},
	})

	enq := srv.EnqueuePrefetch("dl-1:key-1", PrefetchRequest{
		Items: []PrefetchItemInput{
			{FileID: "f-1", StorageID: "st-q", ObjectKey: "Show/ep1.mp4", FileName: "ep1.mp4", SizeBytes: int64(len(payload)), Grant: "g1"},
			{FileID: "f-bad", StorageID: "st-q", ObjectKey: "Doc/book.epub", FileName: "book.epub", SizeBytes: 100, Grant: "g2"},
		},
	})
	if enq.Queued != 1 || enq.SkippedUnsupported != 1 {
		t.Fatalf("unexpected enqueue response: %+v", enq)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		st := srv.CacheStatus()
		if st.CachedCount == 1 && len(st.Active) == 0 && len(st.Queued) == 0 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	st := srv.CacheStatus()
	if st.CachedCount != 1 || st.CacheUsedBytes != int64(len(payload)) {
		t.Fatalf("expected 1 cached file of %d bytes, got %+v", len(payload), st)
	}
	if linkCalls.Load() < 2 {
		t.Fatalf("expected fresh link re-fetch on resume retry, got %d calls", linkCalls.Load())
	}
	if !sawDPoP.Load() || !gotCookieOnSecond.Load() {
		t.Fatalf("expected DPoP on link request and Cookie preserved on CDN retry")
	}

	// Verify file resolves immediately for LAN 302 playback
	res := srv.Resolve("dl-1:key-1", ResolveRequest{StorageID: "st-q", RemoteID: "Show/ep1.mp4", FileName: "ep1.mp4", SizeBytes: int64(len(payload))})
	if !strings.HasPrefix(res.URL, "http://192.168.10.10:18920/lan/v1/stream/") {
		t.Fatalf("expected prefetched file to resolve for LAN playback, got %q", res.URL)
	}
}

func TestPublicIPFilterAndDeriveLinkURL(t *testing.T) {
	for _, blocked := range []string{
		"127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "100.64.0.1",
		"169.254.169.254", "0.0.0.0", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1",
	} {
		ip := netip.MustParseAddr(blocked)
		if isAllowedPublicIP(ip) {
			t.Fatalf("expected %s to be blocked", blocked)
		}
	}
	for _, allowed := range []string{"1.1.1.1", "114.114.114.114", "240e:390:1234::1"} {
		ip := netip.MustParseAddr(allowed)
		if !isAllowedPublicIP(ip) {
			t.Fatalf("expected %s to be allowed", allowed)
		}
	}

	got, err := DeriveLanLinkURL("wss://vplay.example/api/downloaders/dl-1/session", "dl-1")
	if err != nil || got != "https://vplay.example/api/downloaders/dl-1/lan-cache/link" {
		t.Fatalf("unexpected derived link URL: %q err=%v", got, err)
	}
}

func TestPrefetchConcurrencyRunsInParallel(t *testing.T) {
	const workers = 8
	cacheDir := t.TempDir()
	srv, err := New(Config{
		LanURL:                        "http://192.168.10.10:18920",
		CacheDir:                      cacheDir,
		CacheMaxBytes:                 10 * 1024 * 1024,
		PrefetchConcurrency:           workers,
		PrefetchPerStorageConcurrency: workers,
	})
	if err != nil {
		t.Fatal(err)
	}
	srv.prefetch.allowLoopback = true
	srv.prefetch.minDiskFree = 0
	srv.prefetch.cdnClient = srv.prefetch.buildCDNClient()

	payload := []byte("0123456789abcdef")
	var arrived atomic.Int32
	allArrived := make(chan struct{})
	release := make(chan struct{})
	var closeArrived, closeRelease sync.Once
	unlock := func() { closeRelease.Do(func() { close(release) }) }
	defer unlock()

	cdnSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if arrived.Add(1) == workers {
			closeArrived.Do(func() { close(allArrived) })
		}
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(payload)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer cdnSrv.Close()

	linkSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(prefetchLinkResponse{
			URL:       cdnSrv.URL + "/ep.mp4",
			SizeBytes: int64(len(payload)),
		})
	}))
	defer linkSrv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	srv.prefetch.startWorkers(ctx)
	defer func() {
		cancel()
		srv.prefetch.waitWorkers()
	}()

	srv.RegisterSession("dl-1:key-1", SessionAuth{
		LinkURL: linkSrv.URL,
		SignPOST: func(string) (http.Header, error) {
			return http.Header{"DPoP": []string{"proof"}}, nil
		},
	})

	items := make([]PrefetchItemInput, 0, workers)
	// Enqueue in reverse filename order to verify CacheStatus sorts active items deterministically.
	for i := workers; i >= 1; i-- {
		items = append(items, PrefetchItemInput{
			FileID:    fmt.Sprintf("f-%02d", i),
			StorageID: "st-q",
			ObjectKey: fmt.Sprintf("Show/ep%02d.mp4", i),
			FileName:  fmt.Sprintf("ep%02d.mp4", i),
			SizeBytes: int64(len(payload)),
			Grant:     fmt.Sprintf("g-%d", i),
		})
	}
	enq := srv.EnqueuePrefetch("dl-1:key-1", PrefetchRequest{Items: items})
	if enq.Queued != workers {
		t.Fatalf("expected %d queued, got %+v", workers, enq)
	}

	select {
	case <-allArrived:
	case <-time.After(3 * time.Second):
		t.Fatalf("expected all %d workers to run concurrently, only %d arrived", workers, arrived.Load())
	}

	stActive := srv.CacheStatus()
	if len(stActive.Active) != workers {
		t.Fatalf("expected %d active items, got %d", workers, len(stActive.Active))
	}
	for i := 1; i < len(stActive.Active); i++ {
		if stActive.Active[i-1].FileName > stActive.Active[i].FileName {
			t.Fatalf("expected active items sorted by FileName, got %+v", stActive.Active)
		}
	}
	unlock()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		st := srv.CacheStatus()
		if st.CachedCount == workers && len(st.Active) == 0 && len(st.Queued) == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	st := srv.CacheStatus()
	if st.CachedCount != workers || st.CacheUsedBytes != int64(workers*len(payload)) {
		t.Fatalf("expected %d cached files, got %+v", workers, st)
	}
	if st.PrefetchConcurrency != workers || st.PerStorageConcurrency != workers {
		t.Fatalf("expected concurrency metadata %d/%d, got %d/%d", workers, workers, st.PrefetchConcurrency, st.PerStorageConcurrency)
	}
}

func TestPrefetchPerStorageConcurrencyCap(t *testing.T) {
	cacheDir := t.TempDir()
	srv, err := New(Config{
		LanURL:                        "http://192.168.10.10:18920",
		CacheDir:                      cacheDir,
		CacheMaxBytes:                 10 * 1024 * 1024,
		PrefetchConcurrency:           8,
		PrefetchPerStorageConcurrency: 3,
	})
	if err != nil {
		t.Fatal(err)
	}
	srv.prefetch.allowLoopback = true
	srv.prefetch.minDiskFree = 0
	srv.prefetch.cdnClient = srv.prefetch.buildCDNClient()

	payload := []byte("0123456789abcdef")
	var aliyunActive, aliyunPeak, quarkActive, quarkPeak atomic.Int32
	sixArrived := make(chan struct{})
	release := make(chan struct{})
	var closeSix, closeRelease sync.Once
	unlock := func() { closeRelease.Do(func() { close(release) }) }
	defer unlock()

	cdnSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		isAliyun := strings.HasPrefix(r.URL.Path, "/aliyun/")
		if isAliyun {
			cur := aliyunActive.Add(1)
			for {
				prev := aliyunPeak.Load()
				if cur <= prev || aliyunPeak.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer aliyunActive.Add(-1)
		} else {
			cur := quarkActive.Add(1)
			for {
				prev := quarkPeak.Load()
				if cur <= prev || quarkPeak.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer quarkActive.Add(-1)
		}
		if aliyunActive.Load() == 3 && quarkActive.Load() == 3 {
			closeSix.Do(func() { close(sixArrived) })
		}
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(payload)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer cdnSrv.Close()

	linkSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			FileID string `json:"fileId"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		prefix := "/quark/"
		if strings.HasPrefix(req.FileID, "ali-") {
			prefix = "/aliyun/"
		}
		_ = json.NewEncoder(w).Encode(prefetchLinkResponse{
			URL:       cdnSrv.URL + prefix + req.FileID + ".mp4",
			SizeBytes: int64(len(payload)),
		})
	}))
	defer linkSrv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	srv.prefetch.startWorkers(ctx)
	defer func() {
		cancel()
		srv.prefetch.waitWorkers()
	}()

	srv.RegisterSession("dl-1:key-1", SessionAuth{
		LinkURL:  linkSrv.URL,
		SignPOST: func(string) (http.Header, error) { return http.Header{"DPoP": []string{"proof"}}, nil },
	})

	var items []PrefetchItemInput
	for i := 1; i <= 6; i++ {
		items = append(items, PrefetchItemInput{
			FileID: fmt.Sprintf("ali-%d", i), StorageID: "st-aliyun",
			ObjectKey: fmt.Sprintf("A/ep%d.mp4", i), FileName: fmt.Sprintf("ali-%d.mp4", i),
			SizeBytes: int64(len(payload)), Grant: "g",
		})
	}
	for i := 1; i <= 3; i++ {
		items = append(items, PrefetchItemInput{
			FileID: fmt.Sprintf("qk-%d", i), StorageID: "st-quark",
			ObjectKey: fmt.Sprintf("Q/ep%d.mp4", i), FileName: fmt.Sprintf("qk-%d.mp4", i),
			SizeBytes: int64(len(payload)), Grant: "g",
		})
	}
	srv.EnqueuePrefetch("dl-1:key-1", PrefetchRequest{Items: items})

	select {
	case <-sixArrived:
	case <-time.After(3 * time.Second):
		t.Fatalf("expected 3 aliyun + 3 quark running concurrently, got peak ali=%d quark=%d", aliyunPeak.Load(), quarkPeak.Load())
	}
	// Give workers a brief moment to verify aliyun never exceeds cap of 3
	time.Sleep(50 * time.Millisecond)
	if peak := aliyunPeak.Load(); peak > 3 {
		t.Fatalf("expected aliyun peak concurrency <= 3, got %d", peak)
	}
	unlock()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		st := srv.CacheStatus()
		if st.CachedCount == 9 && len(st.Active) == 0 && len(st.Queued) == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	st := srv.CacheStatus()
	if st.CachedCount != 9 || len(st.RecentFailed) != 0 {
		t.Fatalf("expected 9 cached and 0 failed, got cached=%d failed=%+v", st.CachedCount, st.RecentFailed)
	}
	if peak := aliyunPeak.Load(); peak > 3 {
		t.Fatalf("expected aliyun peak concurrency <= 3 after full wave, got %d", peak)
	}
}

func TestPrefetchThrottleRequeueAndRetryClearsFailure(t *testing.T) {
	cacheDir := t.TempDir()
	srv, err := New(Config{
		LanURL:                        "http://192.168.10.10:18920",
		CacheDir:                      cacheDir,
		CacheMaxBytes:                 10 * 1024 * 1024,
		PrefetchConcurrency:           2,
		PrefetchPerStorageConcurrency: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	srv.prefetch.allowLoopback = true
	srv.prefetch.minDiskFree = 0
	srv.prefetch.throttleBackoff = 15 * time.Millisecond
	srv.prefetch.cdnClient = srv.prefetch.buildCDNClient()

	payload := []byte("0123456789abcdef")
	var transientCalls atomic.Int32
	var hardFailEnabled atomic.Bool
	hardFailEnabled.Store(true)

	cdnSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "transient") {
			if transientCalls.Add(1) <= 2 {
				w.WriteHeader(http.StatusForbidden)
				return
			}
		} else if hardFailEnabled.Load() {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.Header().Set("Content-Length", fmt.Sprintf("%d", len(payload)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer cdnSrv.Close()

	linkSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			FileID string `json:"fileId"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		_ = json.NewEncoder(w).Encode(prefetchLinkResponse{
			URL:       cdnSrv.URL + "/" + req.FileID + ".mp4",
			SizeBytes: int64(len(payload)),
		})
	}))
	defer linkSrv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	srv.prefetch.startWorkers(ctx)
	defer func() {
		cancel()
		srv.prefetch.waitWorkers()
	}()

	srv.RegisterSession("dl-1:key-1", SessionAuth{
		LinkURL:  linkSrv.URL,
		SignPOST: func(string) (http.Header, error) { return http.Header{"DPoP": []string{"proof"}}, nil },
	})

	srv.EnqueuePrefetch("dl-1:key-1", PrefetchRequest{
		Items: []PrefetchItemInput{
			{FileID: "transient-1", StorageID: "st-a", ObjectKey: "A/t.mp4", FileName: "t.mp4", SizeBytes: int64(len(payload)), Grant: "g"},
			{FileID: "hard-1", StorageID: "st-a", ObjectKey: "A/h.mp4", FileName: "h.mp4", SizeBytes: int64(len(payload)), Grant: "g"},
		},
	})

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		st := srv.CacheStatus()
		if st.CachedCount == 1 && len(st.RecentFailed) == 1 && len(st.Active) == 0 && len(st.Queued) == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	st := srv.CacheStatus()
	if st.CachedCount != 1 || len(st.RecentFailed) != 1 || st.RecentFailed[0].FileID != "hard-1" {
		t.Fatalf("expected transient-1 cached and hard-1 failed, got %+v", st)
	}

	// Now allow hard-1 to succeed and re-enqueue; failure list should clear immediately and file should cache.
	hardFailEnabled.Store(false)
	srv.EnqueuePrefetch("dl-1:key-1", PrefetchRequest{
		Items: []PrefetchItemInput{
			{FileID: "hard-1", StorageID: "st-a", ObjectKey: "A/h.mp4", FileName: "h.mp4", SizeBytes: int64(len(payload)), Grant: "g"},
		},
	})
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		st = srv.CacheStatus()
		if st.CachedCount == 2 && len(st.RecentFailed) == 0 && len(st.Active) == 0 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if st.CachedCount != 2 || len(st.RecentFailed) != 0 {
		t.Fatalf("expected hard-1 cached and recentFailed cleared, got %+v", st)
	}
}
