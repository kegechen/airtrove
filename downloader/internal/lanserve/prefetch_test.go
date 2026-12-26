package lanserve

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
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
