package lanserve

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLanServeResolveStreamRangeAndSecurity(t *testing.T) {
	cacheDir := t.TempDir()
	watchDir := t.TempDir()
	srcDir := t.TempDir()

	// Create a watch file and a source file to retain in cache
	watchFile := filepath.Join(watchDir, "Episode01.mp4")
	watchData := []byte(strings.Repeat("0123456789", 200))
	if err := os.WriteFile(watchFile, watchData, 0o644); err != nil {
		t.Fatal(err)
	}
	// Ignored temp file in watch dir
	if err := os.WriteFile(filepath.Join(watchDir, "partial.mp4.part"), []byte("partial"), 0o644); err != nil {
		t.Fatal(err)
	}

	archivedSrc := filepath.Join(srcDir, "Movie.mkv")
	archivedData := []byte("HELLO_LAN_DIRECT_PLAY_STREAM")
	if err := os.WriteFile(archivedSrc, archivedData, 0o644); err != nil {
		t.Fatal(err)
	}

	srv, err := New(Config{
		ListenAddr:    "127.0.0.1:18920",
		LanURL:        "http://192.168.1.50:18920",
		CacheDir:      cacheDir,
		CacheMaxBytes: 1024 * 1024,
		WatchDirs:     []string{watchDir},
	})
	if err != nil {
		t.Fatal(err)
	}
	srv.KeepArchived(archivedSrc, "st-1", "Movies/Movie.mkv", "Movie.mkv", int64(len(archivedData)))

	// Resolve exact storageId + objectKey
	res := srv.Resolve("dl-1:key-1", ResolveRequest{
		StorageID:  "st-1",
		RemoteID:   "Movies/Movie.mkv",
		RemotePath: "Movies/Movie.mkv",
		FileName:   "Movie.mkv",
		SizeBytes:  int64(len(archivedData)),
	})
	if !strings.HasPrefix(res.URL, "http://192.168.1.50:18920/lan/v1/stream/") {
		t.Fatalf("unexpected resolved URL: %q", res.URL)
	}

	// Stream via HTTP handler with Range header
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	path := strings.TrimPrefix(res.URL, "http://192.168.1.50:18920")

	req, _ := http.NewRequest(http.MethodGet, ts.URL+path, nil)
	req.Header.Set("Range", "bytes=0-4")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent || string(body) != "HELLO" {
		t.Fatalf("expected 206 HELLO, got %d %q", resp.StatusCode, string(body))
	}
	if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff header")
	}

	// Forged filename extension (.html) in URL must NOT alter Content-Type
	parts := strings.Split(strings.TrimPrefix(path, "/lan/v1/stream/"), "/")
	xssResp, err := http.Get(ts.URL + "/lan/v1/stream/" + parts[0] + "/evil.html")
	if err != nil {
		t.Fatal(err)
	}
	xssResp.Body.Close()
	if ct := xssResp.Header.Get("Content-Type"); ct != "video/x-matroska" {
		t.Fatalf("expected video/x-matroska, got %q", ct)
	}

	// Tampered token must return 403
	badResp, err := http.Get(ts.URL + "/lan/v1/stream/tampered.sig/Movie.mkv")
	if err != nil {
		t.Fatal(err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403, got %d", badResp.StatusCode)
	}

	// Watch dir file resolved by relative path
	watchRes := srv.Resolve("dl-1:key-1", ResolveRequest{
		StorageID:  "other",
		RemoteID:   "Share/Episode01.mp4",
		RemotePath: "Share/Episode01.mp4",
		FileName:   "Episode01.mp4",
		SizeBytes:  int64(len(watchData)),
	})
	if watchRes.URL == "" {
		t.Fatalf("expected watch file to resolve")
	}
}

func TestLRUEvictionSkipsActiveStreamsAndWatchDir(t *testing.T) {
	cacheDir := t.TempDir()
	watchDir := t.TempDir()
	srcDir := t.TempDir()

	wFile := filepath.Join(watchDir, "keep.mp4")
	_ = os.WriteFile(wFile, make([]byte, 500), 0o644)

	f1 := filepath.Join(srcDir, "one.mp4")
	f2 := filepath.Join(srcDir, "two.mp4")
	f3 := filepath.Join(srcDir, "three.mp4")
	_ = os.WriteFile(f1, make([]byte, 100), 0o644)
	_ = os.WriteFile(f2, make([]byte, 100), 0o644)
	_ = os.WriteFile(f3, make([]byte, 100), 0o644)

	srv, err := New(Config{
		LanURL:        "http://192.168.1.50:18920",
		CacheDir:      cacheDir,
		CacheMaxBytes: 250,
		WatchDirs:     []string{watchDir},
	})
	if err != nil {
		t.Fatal(err)
	}

	srv.KeepArchived(f1, "st", "one.mp4", "one.mp4", 100)
	id1 := makeLocalID("cache", "st\x00one.mp4")
	srv.mu.Lock()
	srv.entries[id1].LastAccessAt = time.Now().Add(-2 * time.Hour).Unix()
	srv.activeStreams[id1] = 1 // actively playing -> must NOT be evicted!
	srv.mu.Unlock()

	srv.KeepArchived(f2, "st", "two.mp4", "two.mp4", 100)
	id2 := makeLocalID("cache", "st\x00two.mp4")
	srv.mu.Lock()
	srv.entries[id2].LastAccessAt = time.Now().Add(-1 * time.Hour).Unix()
	srv.mu.Unlock()

	srv.KeepArchived(f3, "st", "three.mp4", "three.mp4", 100)

	srv.mu.RLock()
	_, has1 := srv.entries[id1]
	_, has2 := srv.entries[id2]
	srv.mu.RUnlock()
	if !has1 {
		t.Fatalf("active stream one.mp4 should not have been evicted")
	}
	if has2 {
		t.Fatalf("inactive older two.mp4 should have been evicted")
	}
	if _, err := os.Stat(wFile); err != nil {
		t.Fatalf("watch dir file must never be deleted: %v", err)
	}
}

func TestSafeOpenCheckBlocksEscape(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	secret := filepath.Join(outside, "secret.mp4")
	if err := os.WriteFile(secret, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := safeOpenCheck(root, secret); err == nil {
		t.Fatalf("expected outside path to be rejected")
	}
	if _, _, err := safeOpenCheck(root, filepath.Join(root, "..", filepath.Base(outside), "secret.mp4")); err == nil {
		t.Fatalf("expected traversal path to be rejected")
	}
}

func TestListenFailFastOnConflictAndIndexReload(t *testing.T) {
	occupied, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()

	srvConflict, err := New(Config{
		ListenAddr: occupied.Addr().String(),
		LanURL:     "http://192.168.1.50:18920",
		CacheDir:   t.TempDir(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := srvConflict.Listen(); err == nil {
		_ = srvConflict.Close()
		t.Fatalf("expected Listen to fail on occupied port")
	}

	// Verify cache index persists across restarts
	cacheDir := t.TempDir()
	srcDir := t.TempDir()
	srcFile := filepath.Join(srcDir, "reload.mp4")
	_ = os.WriteFile(srcFile, []byte("persisted-video"), 0o644)

	s1, err := New(Config{LanURL: "http://192.168.1.50:18920", CacheDir: cacheDir, CacheMaxBytes: 1024})
	if err != nil {
		t.Fatal(err)
	}
	s1.KeepArchived(srcFile, "st-9", "Shows/reload.mp4", "reload.mp4", 15)

	s2, err := New(Config{LanURL: "http://192.168.1.50:18920", CacheDir: cacheDir, CacheMaxBytes: 1024})
	if err != nil {
		t.Fatal(err)
	}
	res := s2.Resolve("dl-1:key-1", ResolveRequest{StorageID: "st-9", RemoteID: "Shows/reload.mp4", FileName: "reload.mp4", SizeBytes: 15})
	if res.URL == "" {
		t.Fatalf("expected reloaded cache entry to resolve")
	}
}
