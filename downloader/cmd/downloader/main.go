package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/anacrolix/torrent"
	"github.com/spf13/cobra"
	"github.com/spf13/viper"

	"github.com/bonaysoft/airtrove/downloader/internal/cloud"
	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/lanserve"
	"github.com/bonaysoft/airtrove/downloader/internal/node"
	"github.com/bonaysoft/airtrove/downloader/internal/sessions"
	"github.com/bonaysoft/airtrove/downloader/internal/updater"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

//go:embed version.json
var versionFile []byte

var version = embeddedVersion(versionFile)

const unknownCommit = "unknown"

var (
	commit  = unknownCommit
	builtAt = ""
)

func buildCommit() string {
	if trimmed := strings.TrimSpace(commit); trimmed != "" {
		return trimmed
	}
	return unknownCommit
}

func embeddedVersion(raw []byte) string {
	var file struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		panic(fmt.Errorf("read the embedded version.json: %w", err))
	}
	return file.Version
}

const (
	defaultStateDir            = "/data/state"
	defaultDownloadDir         = "/data/downloads"
	defaultUploadConcurrency   = 4
	defaultPartSizeBytes       = int64(8 * 1024 * 1024)
	defaultProgressInterval    = 10 * time.Second
	defaultPingInterval        = 25 * time.Second
	defaultUpdateCheckInterval = time.Hour
	updateDrainCap             = 6 * time.Hour
	updateHealthyWait          = 2 * time.Minute
	updateRecoverMaxAttempts   = 3
	updateStartupCheckDelay    = 3 * time.Second
	updateDrainPollInterval    = 2 * time.Second
)

func main() {
	ensureWebseedRequestChunkSize()
	if err := newRootCmd().Execute(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func newRootCmd() *cobra.Command {
	v := newViper()

	root := &cobra.Command{
		Use:           "downloader",
		Short:         "Pure-outbound download node for Airtrove",
		Version:       version,
		Args:          cobra.NoArgs,
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(cmd *cobra.Command, _ []string) error {
			cfg, err := loadNodeConfig(cmd, v)
			if err != nil {
				return err
			}
			logger := newLogger(cfg.LogLevel)
			ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
			defer stop()
			if err := serve(ctx, cfg, logger); err != nil {
				logger.Error("downloader stopped with error", "error", err)
				return err
			}
			logger.Info("downloader stopped cleanly")
			return nil
		},
	}

	pf := root.PersistentFlags()
	pf.String("state-dir", defaultStateDir, "directory holding the node key and saved attachments [STATE_DIR]")
	pf.String("log-level", "info", "log level: debug, info, warn, or error [LOG_LEVEL]")
	pf.String("node-name", "", "display name reported to the instance; defaults to the host name [NODE_NAME]")

	f := root.Flags()
	f.String("airtrove-url", "", "Airtrove instance URL to join on startup (requires --node-token) [AIRTROVE_URL]")
	f.String("cloud-url", "", "hosted-download service endpoint (requires --node-token) [CLOUD_URL]")
	f.String("node-token", "", "join code for --airtrove-url, or bearer token for --cloud-url [NODE_TOKEN]")
	f.String("download-dir", defaultDownloadDir, "temporary working directory for active downloads [DOWNLOAD_DIR]")
	f.Float64("seed-ratio", 0, "stop seeding an archived torrent once it uploaded this many times its size (0: no ratio limit) [SEED_RATIO]")
	f.Duration("seed-time", 0, "stop seeding an archived torrent after this long, e.g. 30m or 24h (0: no time limit) [SEED_TIME]")
	f.Int("upload-concurrency", defaultUploadConcurrency, "concurrent multipart upload workers [UPLOAD_CONCURRENCY]")
	f.Int64("part-size-bytes", defaultPartSizeBytes, "preferred multipart upload part size in bytes [PART_SIZE_BYTES]")
	f.Duration("progress-interval", defaultProgressInterval, "minimum interval between task progress updates [PROGRESS_INTERVAL]")
	f.Duration("ping-interval", defaultPingInterval, "WebSocket ping keepalive interval [PING_INTERVAL]")
	f.Duration("torrent-metadata-timeout", engine.DefaultMetadataStall, "fail a torrent download that receives no metadata within this long [TORRENT_METADATA_TIMEOUT]")
	f.Duration("torrent-stall-timeout", engine.DefaultProgressStall, "fail a torrent download that receives no new bytes for this long [TORRENT_STALL_TIMEOUT]")
	f.Int("torrent-listen-port", 0, "fixed BitTorrent listen port (0: random, as before) [TORRENT_LISTEN_PORT]")
	f.Int("max-concurrent-tasks", 0, "most download tasks that run at once across every session; extra tasks wait (0: unlimited) [MAX_CONCURRENT_TASKS]")
	f.Bool("auto-update", true, "update the binary automatically from the release channel [AUTO_UPDATE]")
	f.String("update-channel", "", "release channel: stable, edge, or nightly (default: inferred from the version) [UPDATE_CHANNEL]")
	f.Duration("update-check-interval", defaultUpdateCheckInterval, "how often to check for an update [UPDATE_CHECK_INTERVAL]")
	f.Bool("lan-serve", false, "enable built-in LAN HTTP direct play server [LAN_SERVE]")
	f.String("lan-listen", lanserve.DefaultListenAddr, "LAN direct play HTTP listen address [LAN_LISTEN]")
	f.String("lan-url", "", "override advertised LAN base URL, e.g. http://192.168.1.50:18920 [LAN_URL]")
	f.String("lan-ip-attest-url", "", "signed public exit IP attestation endpoint URL [LAN_IP_ATTEST_URL]")
	f.String("lan-cache-dir", "", "local directory for retained downloaded files (default: <download-dir>/lan-cache) [LAN_CACHE_DIR]")
	f.Int64("lan-cache-max-gb", 200, "maximum retained LAN cache size in GiB (0: unlimited) [LAN_CACHE_MAX_GB]")
	f.Int("lan-cache-concurrency", lanserve.DefaultPrefetchConcurrency, "concurrent LAN cache prefetch workers (1-16) [LAN_CACHE_CONCURRENCY]")
	f.Int("lan-cache-per-storage-concurrency", lanserve.DefaultPrefetchPerStorageLimit, "max concurrent LAN cache prefetch workers per storage (1-16) [LAN_CACHE_PER_STORAGE_CONCURRENCY]")
	f.String("lan-watch-dirs", "", "comma-separated read-only local media directories to serve on LAN [LAN_WATCH_DIRS]")

	_ = v.BindPFlags(pf)
	_ = v.BindPFlags(f)

	root.AddCommand(newJoinCmd(v))
	root.AddCommand(newUpdateCmd(v))
	return root
}

func newJoinCmd(v *viper.Viper) *cobra.Command {
	return &cobra.Command{
		Use:           "join <instance-url> <node-token>",
		Short:         "Join this node to an Airtrove instance",
		Args:          cobra.ExactArgs(2),
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(_ *cobra.Command, args []string) error {
			level, err := parseLogLevel(v.GetString("log-level"))
			if err != nil {
				return err
			}
			logger := newLogger(level)
			stateDir := valueOr(v.GetString("state-dir"), defaultStateDir)
			key, err := node.LoadOrCreateKey(stateDir)
			if err != nil {
				return fmt.Errorf("load the node key: %w", err)
			}
			ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
			defer stop()
			attachment, err := node.Join(ctx, nil, key, args[0], args[1], nodeInfo(valueOr(v.GetString("node-name"), "")), time.Now())
			if err != nil {
				return fmt.Errorf("join %s: %w", args[0], err)
			}
			if err := node.OpenAttachments(stateDir).Save(attachment); err != nil {
				return fmt.Errorf("save the attachment: %w", err)
			}
			logger.Info("joined", "instance", attachment.InstanceURL, "downloaderId", attachment.DownloaderID, "node", key.Thumbprint())
			return nil
		},
	}
}

func newUpdateCmd(v *viper.Viper) *cobra.Command {
	cmd := &cobra.Command{
		Use:           "update",
		Short:         "Check for and apply a downloader update",
		Args:          cobra.NoArgs,
		SilenceUsage:  true,
		SilenceErrors: true,
		RunE: func(c *cobra.Command, _ []string) error {
			cfg, err := loadNodeConfig(c, v)
			if err != nil {
				return err
			}
			logger := newLogger(cfg.LogLevel)
			up := newUpdater(cfg, logger)
			checkOnly, _ := c.Flags().GetBool("check")
			if checkOnly {
				m, ok, err := up.Available(c.Context())
				if err != nil {
					return err
				}
				if !ok {
					logger.Info("the downloader is up to date", "version", version, "channel", cfg.UpdateChannel)
					return nil
				}
				logger.Info("an update is available", "current", version, "available", m.Version, "channel", cfg.UpdateChannel)
				return nil
			}
			applied, err := up.Check(c.Context())
			if err != nil {
				return err
			}
			if !applied {
				logger.Info("the downloader is up to date", "version", version, "channel", cfg.UpdateChannel)
				return nil
			}
			logger.Info("update applied; restart the node to run it")
			return nil
		},
	}
	cmd.Flags().Bool("check", false, "only report whether an update is available [UPDATE_CHECK]")
	return cmd
}

func newViper() *viper.Viper {
	v := viper.New()
	v.SetEnvKeyReplacer(strings.NewReplacer("-", "_"))
	v.AutomaticEnv()
	return v
}

func newLogger(level slog.Level) *slog.Logger {
	return slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: level}))
}

type joinConfig struct {
	InstanceURL string
	Token       string
}

type nodeConfig struct {
	StateDir           string
	DownloadDir        string
	LogLevel           slog.Level
	NodeName           string
	ListenPort         int
	MaxConcurrentTasks int
	UploadConcurrency  int
	PartSizeBytes      int64
	ProgressInterval   time.Duration
	PingInterval       time.Duration
	Seed               engine.SeedPolicy
	TorrentStall       engine.StallLimits
	Join               *joinConfig
	Cloud              *cloud.Config

	AutoUpdate          bool
	UpdateChannel       string
	UpdateCheckInterval time.Duration

	LanServe                      bool
	LanListen                     string
	LanURL                        string
	LanIPAttestURL                string
	LanCacheDir                   string
	LanCacheMaxGB                 int64
	LanCacheConcurrency           int
	LanCachePerStorageConcurrency int
	LanWatchDirs                  []string

	tuneSessions func(*sessions.Config)
	tuneCloud    func(*cloud.Config)
	tuneTorrent  func(*torrent.ClientConfig)
}

func loadNodeConfig(cmd *cobra.Command, v *viper.Viper) (nodeConfig, error) {
	level, err := parseLogLevel(v.GetString("log-level"))
	if err != nil {
		return nodeConfig{}, err
	}
	uploadConcurrency, err := readPositiveInt(cmd, v, "upload-concurrency", "UPLOAD_CONCURRENCY", defaultUploadConcurrency)
	if err != nil {
		return nodeConfig{}, err
	}
	partSizeBytes, err := readPositiveInt64(cmd, v, "part-size-bytes", "PART_SIZE_BYTES", defaultPartSizeBytes)
	if err != nil {
		return nodeConfig{}, err
	}
	progressInterval, err := readPositiveDuration(cmd, v, "progress-interval", "PROGRESS_INTERVAL", defaultProgressInterval)
	if err != nil {
		return nodeConfig{}, err
	}
	pingInterval, err := readPositiveDuration(cmd, v, "ping-interval", "PING_INTERVAL", defaultPingInterval)
	if err != nil {
		return nodeConfig{}, err
	}
	metadataStall, err := readPositiveDuration(cmd, v, "torrent-metadata-timeout", "TORRENT_METADATA_TIMEOUT", engine.DefaultMetadataStall)
	if err != nil {
		return nodeConfig{}, err
	}
	progressStall, err := readPositiveDuration(cmd, v, "torrent-stall-timeout", "TORRENT_STALL_TIMEOUT", engine.DefaultProgressStall)
	if err != nil {
		return nodeConfig{}, err
	}
	seedRatio, err := readNonNegativeFloat64(cmd, v, "seed-ratio", "SEED_RATIO")
	if err != nil {
		return nodeConfig{}, err
	}
	seedTime, err := readNonNegativeDuration(cmd, v, "seed-time", "SEED_TIME")
	if err != nil {
		return nodeConfig{}, err
	}
	listenPort, err := readNonNegativeInt(cmd, v, "torrent-listen-port", "TORRENT_LISTEN_PORT")
	if err != nil {
		return nodeConfig{}, err
	}
	maxConcurrentTasks, err := readNonNegativeInt(cmd, v, "max-concurrent-tasks", "MAX_CONCURRENT_TASKS")
	if err != nil {
		return nodeConfig{}, err
	}
	updateCheckInterval, err := readPositiveDuration(cmd, v, "update-check-interval", "UPDATE_CHECK_INTERVAL", defaultUpdateCheckInterval)
	if err != nil {
		return nodeConfig{}, err
	}
	updateChannel := strings.TrimSpace(v.GetString("update-channel"))
	if updateChannel == "" {
		updateChannel = updater.InferChannel(version)
	}
	if updateChannel != updater.ChannelStable && updateChannel != updater.ChannelEdge && updateChannel != updater.ChannelNightly {
		return nodeConfig{}, fmt.Errorf("UPDATE_CHANNEL %q must be stable, edge, or nightly", updateChannel)
	}

	lanCacheMaxGB, err := readNonNegativeInt64(cmd, v, "lan-cache-max-gb", "LAN_CACHE_MAX_GB", 200)
	if err != nil {
		return nodeConfig{}, err
	}
	lanCacheConcurrency, err := readPositiveInt(cmd, v, "lan-cache-concurrency", "LAN_CACHE_CONCURRENCY", lanserve.DefaultPrefetchConcurrency)
	if err != nil {
		return nodeConfig{}, err
	}
	if lanCacheConcurrency > lanserve.MaxPrefetchConcurrency {
		return nodeConfig{}, fmt.Errorf("LAN_CACHE_CONCURRENCY must be at most %d", lanserve.MaxPrefetchConcurrency)
	}
	lanCachePerStorageConcurrency, err := readPositiveInt(cmd, v, "lan-cache-per-storage-concurrency", "LAN_CACHE_PER_STORAGE_CONCURRENCY", lanserve.DefaultPrefetchPerStorageLimit)
	if err != nil {
		return nodeConfig{}, err
	}
	if lanCachePerStorageConcurrency > lanserve.MaxPrefetchConcurrency {
		return nodeConfig{}, fmt.Errorf("LAN_CACHE_PER_STORAGE_CONCURRENCY must be at most %d", lanserve.MaxPrefetchConcurrency)
	}
	var lanWatchDirs []string
	if rawDirs := strings.TrimSpace(v.GetString("lan-watch-dirs")); rawDirs != "" {
		for _, part := range strings.Split(rawDirs, ",") {
			if trimmed := strings.TrimSpace(part); trimmed != "" {
				lanWatchDirs = append(lanWatchDirs, trimmed)
			}
		}
	}
	downloadDir := valueOr(v.GetString("download-dir"), defaultDownloadDir)
	lanCacheDir := strings.TrimSpace(v.GetString("lan-cache-dir"))
	if lanCacheDir == "" {
		lanCacheDir = filepath.Join(downloadDir, "lan-cache")
	}

	cfg := nodeConfig{
		StateDir:                      valueOr(v.GetString("state-dir"), defaultStateDir),
		DownloadDir:                   downloadDir,
		LogLevel:                      level,
		NodeName:                      strings.TrimSpace(v.GetString("node-name")),
		ListenPort:                    listenPort,
		MaxConcurrentTasks:            maxConcurrentTasks,
		UploadConcurrency:             uploadConcurrency,
		PartSizeBytes:                 partSizeBytes,
		ProgressInterval:              progressInterval,
		PingInterval:                  pingInterval,
		Seed:                          engine.SeedPolicy{Ratio: seedRatio, Time: seedTime},
		TorrentStall:                  engine.StallLimits{Metadata: metadataStall, Progress: progressStall},
		AutoUpdate:                    v.GetBool("auto-update"),
		UpdateChannel:                 updateChannel,
		UpdateCheckInterval:           updateCheckInterval,
		LanServe:                      v.GetBool("lan-serve"),
		LanListen:                     valueOr(v.GetString("lan-listen"), lanserve.DefaultListenAddr),
		LanURL:                        strings.TrimSpace(v.GetString("lan-url")),
		LanIPAttestURL:                strings.TrimSpace(v.GetString("lan-ip-attest-url")),
		LanCacheDir:                   lanCacheDir,
		LanCacheMaxGB:                 lanCacheMaxGB,
		LanCacheConcurrency:           lanCacheConcurrency,
		LanCachePerStorageConcurrency: lanCachePerStorageConcurrency,
		LanWatchDirs:                  lanWatchDirs,
	}

	airtroveURL := strings.TrimSpace(v.GetString("airtrove-url"))
	cloudURL := strings.TrimSpace(v.GetString("cloud-url"))
	nodeToken := strings.TrimSpace(v.GetString("node-token"))

	if airtroveURL != "" && cloudURL != "" {
		return cfg, errors.New("AIRTROVE_URL and CLOUD_URL cannot be set together")
	}
	switch {
	case airtroveURL != "":
		if nodeToken == "" {
			return cfg, errors.New("AIRTROVE_URL and NODE_TOKEN must be set together")
		}
		normalized, err := node.NormalizeInstanceURL(airtroveURL)
		if err != nil {
			return cfg, fmt.Errorf("AIRTROVE_URL: %w", err)
		}
		cfg.Join = &joinConfig{InstanceURL: normalized, Token: nodeToken}
	case cloudURL != "":
		cloudCfg, ok, err := cloud.ParseConfig(cloudURL, nodeToken)
		if err != nil {
			return cfg, err
		}
		if ok {
			cfg.Cloud = &cloudCfg
		}
	case nodeToken != "":
		return cfg, errors.New("NODE_TOKEN requires either AIRTROVE_URL or CLOUD_URL")
	}

	return cfg, nil
}

func parseNodeConfig(args []string) (nodeConfig, error) {
	var parsed nodeConfig
	cmd := newRootCmd()
	v := newViper()
	_ = v.BindPFlags(cmd.PersistentFlags())
	_ = v.BindPFlags(cmd.Flags())
	cmd.RunE = func(c *cobra.Command, _ []string) error {
		var err error
		parsed, err = loadNodeConfig(c, v)
		return err
	}
	cmd.SetArgs(args)
	if err := cmd.Execute(); err != nil {
		return nodeConfig{}, err
	}
	return parsed, nil
}

func newUpdater(cfg nodeConfig, logger *slog.Logger) *updater.Updater {
	exe, err := updater.ResolveExe()
	if err != nil {
		logger.Error("cannot find the executable path", "error", err)
		exe, _ = os.Executable()
	}
	return updater.New(updater.Config{
		ExePath:       exe,
		StateDir:      cfg.StateDir,
		Version:       version,
		Commit:        buildCommit(),
		BuiltAt:       parseBuiltAt(),
		Channel:       cfg.UpdateChannel,
		CheckInterval: cfg.UpdateCheckInterval,
		Logger:        logger,
	})
}

func parseBuiltAt() time.Time {
	if builtAt == "" {
		return time.Time{}
	}
	t, err := time.Parse(time.RFC3339, builtAt)
	if err != nil {
		return time.Time{}
	}
	return t
}

func startUpdater(ctx context.Context, cfg nodeConfig, manager *sessions.Manager, channel *cloud.Channel, logger *slog.Logger) {
	if !cfg.AutoUpdate {
		return
	}
	up := newUpdater(cfg, logger)
	healthy := func() bool {
		if len(manager.Running()) > 0 {
			return true
		}
		return channel != nil && channel.Welcomed()
	}
	go func() {
		outcome, err := up.Recover(healthy, updateHealthyWait, updateRecoverMaxAttempts)
		if err != nil {
			logger.Error("failed to resolve the pending update", "error", err)
		}
		switch outcome {
		case updater.OutcomeRolledBack:
			logger.Info("restarting into the restored binary")
			execSelf(up.ExePath(), logger)
			return
		case updater.OutcomeRetry:
			logger.Info("restarting to retry the update")
			execSelf(up.ExePath(), logger)
			return
		}

		timer := time.NewTimer(updateStartupCheckDelay)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			}
			applied, err := up.Check(ctx)
			if err != nil {
				logger.Warn("update check failed", "error", err)
			} else if applied {
				logger.Info("an update is installed; waiting for transfers to drain before restarting")
				updater.WaitIdle(manager.Busy, updateDrainCap, updateDrainPollInterval)
				logger.Info("restarting into the new binary")
				execSelf(up.ExePath(), logger)
				return
			}
			timer.Reset(jitteredInterval(cfg.UpdateCheckInterval))
		}
	}()
}

func execSelf(exe string, logger *slog.Logger) {
	if err := execReplace(exe, os.Args, os.Environ()); err != nil {
		logger.Error("cannot restart", "error", err)
	}
}

func jitteredInterval(base time.Duration) time.Duration {
	if base <= 0 {
		base = time.Hour
	}
	return time.Duration(float64(base) * (0.75 + rand.Float64()*0.5))
}

func serve(ctx context.Context, cfg nodeConfig, logger *slog.Logger) error {
	key, err := node.LoadOrCreateKey(cfg.StateDir)
	if err != nil {
		return fmt.Errorf("load the node key: %w", err)
	}
	attachments := node.OpenAttachments(cfg.StateDir)

	joinOnStart(ctx, key, attachments, cfg.Join, cfg.NodeName, logger)

	router, torrentEngine, err := newEngines(cfg.DownloadDir, cfg.ListenPort, cfg.Seed, cfg.TorrentStall, cfg.ProgressInterval, cfg.tuneTorrent, logger)
	if err != nil {
		return fmt.Errorf("start download engines: %w", err)
	}
	defer func() {
		if err := router.Close(); err != nil {
			logger.Warn("download engines stopped with error", "error", err)
		}
	}()

	up := uploader.New(uploader.Config{
		Concurrency:      cfg.UploadConcurrency,
		PartSizeBytes:    cfg.PartSizeBytes,
		ProgressInterval: cfg.ProgressInterval,
	})

	var channel *cloud.Channel
	if cfg.Cloud != nil {
		cloudCfg := *cfg.Cloud
		cloudCfg.Key = key
		cloudCfg.Attachments = attachments
		cloudCfg.NodeInfo = nodeInfo(cfg.NodeName)
		cloudCfg.PingInterval = cfg.PingInterval
		cloudCfg.Logger = logger
		if cfg.tuneCloud != nil {
			cfg.tuneCloud(&cloudCfg)
		}
		if channel, err = cloud.New(cloudCfg); err != nil {
			return fmt.Errorf("start the hosted-download channel: %w", err)
		}
	}

	var lanSrv *lanserve.Server
	if cfg.LanServe {
		lanSrv, err = lanserve.New(lanserve.Config{
			ListenAddr:                    cfg.LanListen,
			LanURL:                        cfg.LanURL,
			CacheDir:                      cfg.LanCacheDir,
			CacheMaxBytes:                 cfg.LanCacheMaxGB * 1024 * 1024 * 1024,
			PrefetchConcurrency:           cfg.LanCacheConcurrency,
			PrefetchPerStorageConcurrency: cfg.LanCachePerStorageConcurrency,
			WatchDirs:                     cfg.LanWatchDirs,
			IPAttestURL:                   cfg.LanIPAttestURL,
			Logger:                        logger,
		})
		if err != nil {
			return fmt.Errorf("start LAN direct play server: %w", err)
		}
		if err := lanSrv.Listen(); err != nil {
			return fmt.Errorf("listen LAN direct play server: %w", err)
		}
		defer func() { _ = lanSrv.Close() }()
	}

	sessionsCfg := sessions.Config{
		Key:                key,
		Attachments:        attachments,
		DownloadDir:        cfg.DownloadDir,
		ReportsDir:         filepath.Join(cfg.StateDir, "hash-reports"),
		PartSizeBytes:      cfg.PartSizeBytes,
		Engine:             router,
		Stream:             torrentEngine,
		Uploader:           up,
		Holds:              torrentEngine.Holds,
		AgentVersion:       version,
		AgentCommit:        buildCommit(),
		PingInterval:       cfg.PingInterval,
		MaxConcurrentTasks: cfg.MaxConcurrentTasks,
		Lan:                lanSrv,
		Logger:             logger,
		OnRevoked: func(attachment node.Attachment, status int) {
			logger.Warn("attachment revoked", "instance", attachment.InstanceURL, "downloaderId", attachment.DownloaderID, "source", attachment.Source, "status", status)
			if channel != nil {
				channel.Revoked(attachment, status)
			}
		},
	}
	if channel != nil {
		sessionsCfg.OnTaskEnd = channel.TaskEnded
		sessionsCfg.OnReleased = channel.Released
		sessionsCfg.OnNotify = channel.Notify
	}
	if cfg.tuneSessions != nil {
		cfg.tuneSessions(&sessionsCfg)
	}
	manager, err := sessions.New(sessionsCfg)
	if err != nil {
		return fmt.Errorf("start sessions: %w", err)
	}

	logStartup(logger, cfg, key.Thumbprint())

	startUpdater(ctx, cfg, manager, channel, logger)

	if channel == nil && lanSrv == nil {
		return manager.Run(ctx)
	}
	var wg sync.WaitGroup
	if channel != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = channel.Run(ctx, manager)
		}()
	}
	if lanSrv != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := lanSrv.Run(ctx); err != nil {
				logger.Error("LAN direct play server stopped with error", "error", err)
			}
		}()
	}
	err = manager.Run(ctx)
	wg.Wait()
	return err
}

func logStartup(logger *slog.Logger, cfg nodeConfig, nodeThumbprint string) {
	mode := "starting downloader (pure outbound mode, no inbound HTTP ports)"
	if cfg.LanServe {
		mode = "starting downloader (LAN direct play HTTP server enabled)"
	}
	logger.Info(mode,
		"version", version,
		"commit", buildCommit(),
		"node", nodeThumbprint,
		"stateDir", cfg.StateDir,
		"downloadDir", cfg.DownloadDir,
		"seedRatio", cfg.Seed.Ratio,
		"seedTime", cfg.Seed.Time,
		"cloud", cfg.Cloud != nil,
		"lanServe", cfg.LanServe,
	)
}

func joinOnStart(ctx context.Context, key *node.Key, attachments *node.Attachments, join *joinConfig, nodeName string, logger *slog.Logger) {
	if join == nil {
		return
	}
	if _, ok, err := attachments.ForInstance(join.InstanceURL); err != nil {
		logger.Error("failed to read attachments", "error", err)
		return
	} else if ok {
		logger.Info("already joined; skipping AIRTROVE_URL join", "instance", join.InstanceURL)
		return
	}
	attachment, err := node.Join(ctx, nil, key, join.InstanceURL, join.Token, nodeInfo(nodeName), time.Now())
	if err != nil {
		logger.Error("join failed", "instance", join.InstanceURL, "error", err)
		return
	}
	if err := attachments.Save(attachment); err != nil {
		logger.Error("failed to save the attachment", "error", err)
		return
	}
	logger.Info("joined", "instance", join.InstanceURL, "downloaderId", attachment.DownloaderID)
}

func nodeInfo(name string) node.NodeInfo {
	name = strings.TrimSpace(name)
	if name == "" {
		name, _ = os.Hostname()
	}
	return node.NodeInfo{NodeName: name, AgentVersion: version, AgentCommit: buildCommit(), Platform: runtime.GOOS + "/" + runtime.GOARCH}
}

func newEngines(downloadDir string, listenPort int, seed engine.SeedPolicy, stall engine.StallLimits, progressInterval time.Duration, configure func(*torrent.ClientConfig), logger *slog.Logger) (*engine.Router, *engine.TorrentEngine, error) {
	torrentEngine, err := engine.NewTorrent(engine.TorrentConfig{
		DownloadDir:      downloadDir,
		ListenPort:       listenPort,
		Seed:             seed,
		Stall:            stall,
		ProgressInterval: progressInterval,
		Logger:           logger,
		Configure:        configure,
	})
	if err != nil {
		return nil, nil, err
	}
	return &engine.Router{
		HTTP:    engine.NewHTTP(engine.HTTPConfig{ProgressInterval: progressInterval}),
		Torrent: torrentEngine,
	}, torrentEngine, nil
}

func readPositiveInt(cmd *cobra.Command, v *viper.Viper, key, envName string, fallback int) (int, error) {
	var val int
	if cmd.Flags().Changed(key) {
		val = v.GetInt(key)
	} else {
		raw := strings.TrimSpace(v.GetString(key))
		if raw == "" {
			return fallback, nil
		}
		parsed, err := strconv.Atoi(raw)
		if err != nil {
			return 0, fmt.Errorf("%s: %w", envName, err)
		}
		val = parsed
	}
	if val <= 0 {
		return 0, fmt.Errorf("%s must be positive", envName)
	}
	return val, nil
}

func readNonNegativeInt(cmd *cobra.Command, v *viper.Viper, key, envName string) (int, error) {
	var val int
	if cmd.Flags().Changed(key) {
		val = v.GetInt(key)
	} else {
		raw := strings.TrimSpace(v.GetString(key))
		if raw == "" {
			return 0, nil
		}
		parsed, err := strconv.Atoi(raw)
		if err != nil {
			return 0, fmt.Errorf("%s: %w", envName, err)
		}
		val = parsed
	}
	if val < 0 {
		return 0, fmt.Errorf("%s must not be negative", envName)
	}
	return val, nil
}

func readNonNegativeInt64(cmd *cobra.Command, v *viper.Viper, key, envName string, fallback int64) (int64, error) {
	var val int64
	if cmd.Flags().Changed(key) {
		val = v.GetInt64(key)
	} else {
		raw := strings.TrimSpace(v.GetString(key))
		if raw == "" {
			return fallback, nil
		}
		parsed, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return 0, fmt.Errorf("%s: %w", envName, err)
		}
		val = parsed
	}
	if val < 0 {
		return 0, fmt.Errorf("%s must not be negative", envName)
	}
	return val, nil
}

func readPositiveInt64(cmd *cobra.Command, v *viper.Viper, key, envName string, fallback int64) (int64, error) {
	var val int64
	if cmd.Flags().Changed(key) {
		val = v.GetInt64(key)
	} else {
		raw := strings.TrimSpace(v.GetString(key))
		if raw == "" {
			return fallback, nil
		}
		parsed, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return 0, fmt.Errorf("%s: %w", envName, err)
		}
		val = parsed
	}
	if val <= 0 {
		return 0, fmt.Errorf("%s must be positive", envName)
	}
	return val, nil
}

func readPositiveDuration(cmd *cobra.Command, v *viper.Viper, key, envName string, fallback time.Duration) (time.Duration, error) {
	var val time.Duration
	if cmd.Flags().Changed(key) {
		val = v.GetDuration(key)
	} else {
		raw := strings.TrimSpace(v.GetString(key))
		if raw == "" {
			return fallback, nil
		}
		parsed, err := time.ParseDuration(raw)
		if err != nil {
			return 0, fmt.Errorf("%s: %w", envName, err)
		}
		val = parsed
	}
	if val <= 0 {
		return 0, fmt.Errorf("%s must be positive", envName)
	}
	return val, nil
}

func readNonNegativeFloat64(cmd *cobra.Command, v *viper.Viper, key, envName string) (float64, error) {
	var val float64
	if cmd.Flags().Changed(key) {
		val = v.GetFloat64(key)
	} else {
		raw := strings.TrimSpace(v.GetString(key))
		if raw == "" {
			return 0, nil
		}
		parsed, err := strconv.ParseFloat(raw, 64)
		if err != nil {
			return 0, fmt.Errorf("%s: %w", envName, err)
		}
		val = parsed
	}
	if val < 0 {
		return 0, fmt.Errorf("%s must not be negative", envName)
	}
	return val, nil
}

func readNonNegativeDuration(cmd *cobra.Command, v *viper.Viper, key, envName string) (time.Duration, error) {
	var val time.Duration
	if cmd.Flags().Changed(key) {
		val = v.GetDuration(key)
	} else {
		raw := strings.TrimSpace(v.GetString(key))
		if raw == "" {
			return 0, nil
		}
		parsed, err := time.ParseDuration(raw)
		if err != nil {
			return 0, fmt.Errorf("%s: %w", envName, err)
		}
		val = parsed
	}
	if val < 0 {
		return 0, fmt.Errorf("%s must not be negative", envName)
	}
	return val, nil
}

func valueOr(raw, fallback string) string {
	if v := strings.TrimSpace(raw); v != "" {
		return v
	}
	return fallback
}

func parseLogLevel(raw string) (slog.Level, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "info":
		return slog.LevelInfo, nil
	case "debug":
		return slog.LevelDebug, nil
	case "warn", "warning":
		return slog.LevelWarn, nil
	case "error":
		return slog.LevelError, nil
	default:
		return 0, fmt.Errorf("LOG_LEVEL %q must be debug, info, warn, or error", raw)
	}
}
