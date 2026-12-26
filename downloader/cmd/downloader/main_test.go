package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/node"
	"github.com/bonaysoft/airtrove/downloader/internal/sessions"
)

var allDownloaderEnvKeys = []string{
	"STATE_DIR",
	"DOWNLOAD_DIR",
	"LOG_LEVEL",
	"AIRTROVE_URL",
	"CLOUD_URL",
	"NODE_TOKEN",
	"SEED_RATIO",
	"SEED_TIME",
	"UPLOAD_CONCURRENCY",
	"PART_SIZE_BYTES",
	"PROGRESS_INTERVAL",
	"PING_INTERVAL",
	"TORRENT_METADATA_TIMEOUT",
	"TORRENT_STALL_TIMEOUT",
	"TORRENT_LISTEN_PORT",
	"MAX_CONCURRENT_TASKS",
	"NODE_NAME",
	"AUTO_UPDATE",
	"UPDATE_CHANNEL",
	"UPDATE_CHECK_INTERVAL",
	"LAN_SERVE",
	"LAN_LISTEN",
	"LAN_URL",
	"LAN_IP_ATTEST_URL",
	"LAN_CACHE_DIR",
	"LAN_CACHE_MAX_GB",
	"LAN_CACHE_CONCURRENCY",
	"LAN_CACHE_PER_STORAGE_CONCURRENCY",
	"LAN_WATCH_DIRS",
}

func setEnv(t *testing.T, values map[string]string) {
	t.Helper()
	for _, key := range allDownloaderEnvKeys {
		t.Setenv(key, values[key])
	}
}

func TestParseNodeConfigDefaults(t *testing.T) {
	setEnv(t, nil)
	cfg, err := parseNodeConfig(nil)
	if err != nil {
		t.Fatalf("parseNodeConfig = %v", err)
	}
	if cfg.StateDir != defaultStateDir || cfg.DownloadDir != defaultDownloadDir ||
		cfg.LogLevel != slog.LevelInfo || cfg.UploadConcurrency != defaultUploadConcurrency ||
		cfg.PartSizeBytes != defaultPartSizeBytes || cfg.ProgressInterval != defaultProgressInterval ||
		cfg.PingInterval != defaultPingInterval || cfg.Seed.Enabled() || cfg.Join != nil || cfg.Cloud != nil ||
		cfg.ListenPort != 0 || cfg.MaxConcurrentTasks != 0 || cfg.NodeName != "" ||
		!cfg.AutoUpdate || cfg.UpdateChannel != "stable" || cfg.UpdateCheckInterval != defaultUpdateCheckInterval {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}
	// [spec: downloads/tasks/progress/quiet-progress]
	if cfg.ProgressInterval != 10*time.Second {
		t.Fatalf("default progress interval = %s, want 10s", cfg.ProgressInterval)
	}
	if cfg.LanCacheConcurrency != 2 {
		t.Fatalf("default lan cache concurrency = %d, want 2", cfg.LanCacheConcurrency)
	}
	if cfg.LanCachePerStorageConcurrency != 4 {
		t.Fatalf("default lan cache per-storage concurrency = %d, want 4", cfg.LanCachePerStorageConcurrency)
	}
}

func TestParseNodeConfigLanCacheConcurrency(t *testing.T) {
	setEnv(t, map[string]string{
		"LAN_CACHE_CONCURRENCY":             "8",
		"LAN_CACHE_PER_STORAGE_CONCURRENCY": "5",
	})
	cfg, err := parseNodeConfig(nil)
	if err != nil {
		t.Fatalf("from env: %v", err)
	}
	if cfg.LanCacheConcurrency != 8 || cfg.LanCachePerStorageConcurrency != 5 {
		t.Fatalf("from env concurrency = %d/%d, want 8/5", cfg.LanCacheConcurrency, cfg.LanCachePerStorageConcurrency)
	}

	cfg, err = parseNodeConfig([]string{"--lan-cache-concurrency", "6", "--lan-cache-per-storage-concurrency", "3"})
	if err != nil {
		t.Fatalf("from flag: %v", err)
	}
	if cfg.LanCacheConcurrency != 6 || cfg.LanCachePerStorageConcurrency != 3 {
		t.Fatalf("flag override concurrency = %d/%d, want 6/3", cfg.LanCacheConcurrency, cfg.LanCachePerStorageConcurrency)
	}

	for _, bad := range []string{"0", "-1", "17"} {
		setEnv(t, map[string]string{"LAN_CACHE_CONCURRENCY": bad})
		if _, err := parseNodeConfig(nil); err == nil {
			t.Fatalf("expected error for LAN_CACHE_CONCURRENCY=%s", bad)
		}
		setEnv(t, map[string]string{"LAN_CACHE_PER_STORAGE_CONCURRENCY": bad})
		if _, err := parseNodeConfig(nil); err == nil {
			t.Fatalf("expected error for LAN_CACHE_PER_STORAGE_CONCURRENCY=%s", bad)
		}
	}
}

func TestParseNodeConfigReadsEnvAndFlagsOverrideIt(t *testing.T) {
	setEnv(t, map[string]string{
		"STATE_DIR":          "/tmp/state",
		"DOWNLOAD_DIR":       "/tmp/dl",
		"LOG_LEVEL":          "debug",
		"AIRTROVE_URL":       "https://airtrove.example/",
		"NODE_TOKEN":         "akj_one",
		"SEED_RATIO":         "1.5",
		"SEED_TIME":          "2h",
		"UPLOAD_CONCURRENCY": "8",
		"PART_SIZE_BYTES":    "5242880",
		"PROGRESS_INTERVAL":  "5s",
		"PING_INTERVAL":      "10s",
	})
	cfg, err := parseNodeConfig(nil)
	if err != nil {
		t.Fatalf("from env: %v", err)
	}
	if cfg.StateDir != "/tmp/state" || cfg.DownloadDir != "/tmp/dl" || cfg.LogLevel != slog.LevelDebug ||
		cfg.Join == nil || cfg.Join.InstanceURL != "https://airtrove.example" || cfg.Join.Token != "akj_one" ||
		cfg.Cloud != nil || cfg.Seed != (engine.SeedPolicy{Ratio: 1.5, Time: 2 * time.Hour}) ||
		cfg.UploadConcurrency != 8 || cfg.PartSizeBytes != 5242880 ||
		cfg.ProgressInterval != 5*time.Second || cfg.PingInterval != 10*time.Second {
		t.Fatalf("from env = %+v", cfg)
	}

	cfg, err = parseNodeConfig([]string{
		"--state-dir", "/var/state",
		"--log-level", "warn",
		"--seed-ratio", "0.5",
		"--seed-time=30m",
		"--upload-concurrency", "2",
	})
	if err != nil {
		t.Fatalf("flags over env: %v", err)
	}
	if cfg.StateDir != "/var/state" || cfg.LogLevel != slog.LevelWarn ||
		cfg.Seed != (engine.SeedPolicy{Ratio: 0.5, Time: 30 * time.Minute}) ||
		cfg.UploadConcurrency != 2 {
		t.Fatalf("flags over env = %+v", cfg)
	}
}

// [spec: downloads/tasks/progress/stalled-torrent-fails]
func TestParseNodeConfigReadsTorrentStallLimits(t *testing.T) {
	setEnv(t, nil)
	cfg, err := parseNodeConfig(nil)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.TorrentStall != (engine.StallLimits{Metadata: time.Hour, Progress: 6 * time.Hour}) {
		t.Fatalf("default stall limits = %+v, want 1h and 6h", cfg.TorrentStall)
	}

	setEnv(t, map[string]string{"TORRENT_METADATA_TIMEOUT": "30m", "TORRENT_STALL_TIMEOUT": "12h"})
	if cfg, err = parseNodeConfig(nil); err != nil {
		t.Fatal(err)
	}
	if cfg.TorrentStall != (engine.StallLimits{Metadata: 30 * time.Minute, Progress: 12 * time.Hour}) {
		t.Fatalf("stall limits from env = %+v", cfg.TorrentStall)
	}

	if cfg, err = parseNodeConfig([]string{"--torrent-metadata-timeout=2h", "--torrent-stall-timeout", "1h"}); err != nil {
		t.Fatal(err)
	}
	if cfg.TorrentStall != (engine.StallLimits{Metadata: 2 * time.Hour, Progress: time.Hour}) {
		t.Fatalf("stall limits from flags over env = %+v", cfg.TorrentStall)
	}

	for _, vars := range []map[string]string{{"TORRENT_METADATA_TIMEOUT": "0s"}, {"TORRENT_STALL_TIMEOUT": "soon"}} {
		setEnv(t, vars)
		if _, err := parseNodeConfig(nil); err == nil {
			t.Errorf("vars=%v: expected an error", vars)
		}
	}
}

func TestParseNodeConfigReadsNativeDeploymentFlags(t *testing.T) {
	setEnv(t, map[string]string{
		"NODE_NAME":            "seedbox-1",
		"TORRENT_LISTEN_PORT":  "51413",
		"MAX_CONCURRENT_TASKS": "2",
	})
	cfg, err := parseNodeConfig(nil)
	if err != nil {
		t.Fatalf("from env: %v", err)
	}
	if cfg.NodeName != "seedbox-1" || cfg.ListenPort != 51413 || cfg.MaxConcurrentTasks != 2 {
		t.Fatalf("from env = %+v", cfg)
	}

	cfg, err = parseNodeConfig([]string{"--node-name", "box-2", "--torrent-listen-port", "60000", "--max-concurrent-tasks", "1"})
	if err != nil {
		t.Fatalf("flags over env: %v", err)
	}
	if cfg.NodeName != "box-2" || cfg.ListenPort != 60000 || cfg.MaxConcurrentTasks != 1 {
		t.Fatalf("flags over env = %+v", cfg)
	}
}

func TestNodeInfoFallsBackToTheHostName(t *testing.T) {
	host, _ := os.Hostname()
	if got := nodeInfo("").NodeName; got != host {
		t.Fatalf("nodeInfo(\"\") = %q, want the host name %q", got, host)
	}
	if got := nodeInfo("  box-1  ").NodeName; got != "box-1" {
		t.Fatalf("nodeInfo(\"  box-1  \") = %q, want box-1", got)
	}
}

func TestParseNodeConfigReadsUpdateFlags(t *testing.T) {
	setEnv(t, map[string]string{
		"AUTO_UPDATE":           "false",
		"UPDATE_CHANNEL":        "edge",
		"UPDATE_CHECK_INTERVAL": "30m",
	})
	cfg, err := parseNodeConfig(nil)
	if err != nil {
		t.Fatalf("from env: %v", err)
	}
	if cfg.AutoUpdate || cfg.UpdateChannel != "edge" || cfg.UpdateCheckInterval != 30*time.Minute {
		t.Fatalf("from env = %+v", cfg)
	}

	cfg, err = parseNodeConfig([]string{"--auto-update", "--update-channel", "nightly", "--update-check-interval", "45m"})
	if err != nil {
		t.Fatalf("flags over env: %v", err)
	}
	if !cfg.AutoUpdate || cfg.UpdateChannel != "nightly" || cfg.UpdateCheckInterval != 45*time.Minute {
		t.Fatalf("flags over env = %+v", cfg)
	}
}

func TestParseNodeConfigRejectsInvalidValues(t *testing.T) {
	for _, tc := range []struct {
		name string
		args []string
		vars map[string]string
	}{
		{"invalid seed ratio env", nil, map[string]string{"SEED_RATIO": "lots"}},
		{"invalid seed time env", nil, map[string]string{"SEED_TIME": "forever"}},
		{"negative seed ratio flag", []string{"--seed-ratio=-1"}, nil},
		{"negative seed time flag", []string{"--seed-time=-1s"}, nil},
		{"invalid upload concurrency", nil, map[string]string{"UPLOAD_CONCURRENCY": "0"}},
		{"invalid part size", nil, map[string]string{"PART_SIZE_BYTES": "-5"}},
		{"invalid progress interval", nil, map[string]string{"PROGRESS_INTERVAL": "bad"}},
		{"invalid ping interval", nil, map[string]string{"PING_INTERVAL": "0s"}},
		{"invalid log level", nil, map[string]string{"LOG_LEVEL": "verbose"}},
		{"airtrove without token", nil, map[string]string{"AIRTROVE_URL": "https://airtrove.example"}},
		{"airtrove invalid url", nil, map[string]string{"AIRTROVE_URL": "ftp://airtrove.example", "NODE_TOKEN": "akj_1"}},
		{"cloud without token", nil, map[string]string{"CLOUD_URL": "https://cloud.example/v1/hosted-download"}},
		{"cloud invalid url", nil, map[string]string{"CLOUD_URL": "ftp://x", "NODE_TOKEN": "t"}},
		{"token without url", nil, map[string]string{"NODE_TOKEN": "akj_1"}},
		{"both airtrove and cloud", nil, map[string]string{"AIRTROVE_URL": "https://a.example", "CLOUD_URL": "https://c.example", "NODE_TOKEN": "t"}},
		{"invalid torrent listen port", nil, map[string]string{"TORRENT_LISTEN_PORT": "lots"}},
		{"negative torrent listen port", nil, map[string]string{"TORRENT_LISTEN_PORT": "-1"}},
		{"negative max concurrent tasks", nil, map[string]string{"MAX_CONCURRENT_TASKS": "-2"}},
		{"invalid max concurrent tasks", nil, map[string]string{"MAX_CONCURRENT_TASKS": "many"}},
		{"invalid update channel", nil, map[string]string{"UPDATE_CHANNEL": "beta"}},
		{"invalid update interval", nil, map[string]string{"UPDATE_CHECK_INTERVAL": "soon"}},
		{"unknown flag", []string{"--unknown"}, nil},
		{"unexpected positional arg", []string{"extra"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			setEnv(t, tc.vars)
			if _, err := parseNodeConfig(tc.args); err == nil {
				t.Errorf("args=%v vars=%v: expected an error", tc.args, tc.vars)
			}
		})
	}
}

func TestRootCommandHelpAndVersionSucceed(t *testing.T) {
	for _, flag := range []string{"--help", "--version"} {
		t.Run(flag, func(t *testing.T) {
			var out bytes.Buffer
			cmd := newRootCmd()
			cmd.SetOut(&out)
			cmd.SetErr(&out)
			cmd.SetArgs([]string{flag})
			if err := cmd.Execute(); err != nil {
				t.Fatalf("%s failed: %v", flag, err)
			}
			if out.Len() == 0 {
				t.Fatalf("%s produced no output", flag)
			}
		})
	}
}

func TestJoinOnStartJoinsInstanceOnce(t *testing.T) {
	joins := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		joins++
		var body struct {
			NodePublicKey node.PublicJWK `json:"nodePublicKey"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"downloaderId":      "dl-1",
			"sessionUrl":        "ws://" + r.Host + "/api/downloaders/dl-1/session",
			"nodeKeyThumbprint": thumbprint(body.NodePublicKey),
		})
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	key, err := node.LoadOrCreateKey(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	attachments := node.OpenAttachments(stateDir)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	join := &joinConfig{InstanceURL: srv.URL, Token: "akj_one"}
	joinOnStart(context.Background(), key, attachments, join, "", logger)
	joinOnStart(context.Background(), key, attachments, join, "", logger)
	if joins != 1 {
		t.Fatalf("joins = %d, want 1 (an instance already joined is skipped)", joins)
	}

	saved, ok, err := attachments.ForInstance(srv.URL)
	if err != nil || !ok {
		t.Fatalf("attachment = %v, %v", ok, err)
	}
	target := sessions.AttachmentTarget(key, saved)
	if saved.DownloaderID != "dl-1" || target.SessionURL != "ws://"+strings.TrimPrefix(srv.URL, "http://")+"/api/downloaders/dl-1/session" {
		t.Fatalf("session = %+v, want the saved attachment", target)
	}
	header, err := target.Authorize(context.Background())
	if err != nil || header.Get("DPoP") == "" || header.Get("Authorization") != "" {
		t.Fatalf("authorize = %v, %v", header, err)
	}
}

func thumbprint(jwk node.PublicJWK) string {
	sum := sha256.Sum256([]byte(`{"crv":"` + jwk.Crv + `","kty":"` + jwk.Kty + `","x":"` + jwk.X + `"}`))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// [spec: downloads/nodes/version-and-commit-shown]
func TestStartupLogNamesVersionAndCommit(t *testing.T) {
	previousVersion, previousCommit := version, commit
	t.Cleanup(func() { version, commit = previousVersion, previousCommit })
	version, commit = "1.2.0", "abc1234"

	var out bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&out, nil))
	logStartup(logger, nodeConfig{StateDir: "/data/state", DownloadDir: "/data/downloads"}, "thumb-1")
	got := out.String()
	if !strings.Contains(got, "version=1.2.0") || !strings.Contains(got, "commit=abc1234") {
		t.Fatalf("startup log = %q, want version=1.2.0 and commit=abc1234", got)
	}
}

// [spec: downloads/nodes/version-and-commit-shown]
func TestUnstampedBuildReportsUnknownCommit(t *testing.T) {
	if unknownCommit != "unknown" {
		t.Fatalf("unknownCommit = %q, want unknown", unknownCommit)
	}
	previousCommit := commit
	t.Cleanup(func() { commit = previousCommit })
	commit = ""

	if got := buildCommit(); got != "unknown" {
		t.Fatalf("buildCommit() = %q, want unknown", got)
	}
	if got := nodeInfo("box-1").AgentCommit; got != "unknown" {
		t.Fatalf("nodeInfo(\"box-1\").AgentCommit = %q, want unknown", got)
	}
	var out bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&out, nil))
	logStartup(logger, nodeConfig{}, "thumb-1")
	if got := out.String(); !strings.Contains(got, "commit=unknown") {
		t.Fatalf("startup log = %q, want commit=unknown", got)
	}
}
