package sessions

import (
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/aria2"
	"github.com/bonaysoft/airtrove/downloader/internal/hashcache"
	"github.com/bonaysoft/airtrove/downloader/internal/lanserve"
	"github.com/bonaysoft/airtrove/downloader/internal/node"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/runner"
	"github.com/bonaysoft/airtrove/downloader/internal/wsclient"
)

const defaultPollInterval = 2 * time.Second

type Target struct {
	Key         string
	SessionURL  string
	InstanceURL string
	Source      string
	Authorize   func(ctx context.Context) (http.Header, error)
	Attachment  node.Attachment
}

type Config struct {
	Key           *node.Key
	Attachments   *node.Attachments
	DownloadDir   string
	ReportsDir    string
	PartSizeBytes int64
	Engine        runner.DownloadEngine
	Stream        runner.StreamEngine
	Uploader      runner.DirectUploader

	AgentVersion string
	AgentCommit  string
	PingInterval time.Duration
	PollInterval time.Duration
	Logger       *slog.Logger

	MaxConcurrentTasks int
	Lan                *lanserve.Server

	OnRevoked  func(attachment node.Attachment, status int)
	OnTaskEnd  func(attachment node.Attachment, end runner.TaskEnd)
	OnReleased func(attachment node.Attachment, downloadID, reason string)
	OnNotify   func(notification protocol.RpcNotification)
	Holds      func(engineID string) bool

	Client func(*wsclient.Config)
}

type Manager struct {
	cfg    Config
	logger *slog.Logger
	gate   *runner.Gate

	mu         sync.Mutex
	running    map[string]*session
	refused    map[string]string
	heldAborts map[string][]heldAbort
	pending    map[string]*pendingDetach
	wg         sync.WaitGroup
	nudge      chan struct{}
}

type pendingDetach struct {
	swept  bool
	logged bool
}

type heldAbort struct {
	downloadID string
	reason     string
}

type session struct {
	target   Target
	identity string
	runner   *runner.Runner
	reports  *hashcache.Reporter
	cancel   context.CancelFunc
	done     chan struct{}
	stopping bool
}

type TaskUsage struct {
	Attachment node.Attachment
	runner.TaskUsage
}

func New(cfg Config) (*Manager, error) {
	if cfg.Key == nil || cfg.Attachments == nil {
		return nil, errors.New("Key and Attachments are required")
	}
	if cfg.Engine == nil || cfg.Uploader == nil {
		return nil, errors.New("Engine and Uploader are required")
	}
	if strings.TrimSpace(cfg.DownloadDir) == "" {
		return nil, errors.New("DownloadDir is required")
	}
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = defaultPollInterval
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	pending := map[string]*pendingDetach{}
	if keys, err := cfg.Attachments.Detached(); err != nil {
		logger.Error("failed to read the detached attachment record", "error", err)
	} else {
		for _, key := range keys {
			pending[key] = &pendingDetach{}
		}
	}
	return &Manager{
		cfg:        cfg,
		logger:     logger,
		gate:       runner.NewGate(cfg.MaxConcurrentTasks),
		running:    map[string]*session{},
		refused:    map[string]string{},
		heldAborts: map[string][]heldAbort{},
		pending:    pending,
		nudge:      make(chan struct{}, 1),
	}, nil
}

func (m *Manager) Run(ctx context.Context) error {
	defer m.wg.Wait()
	ticker := time.NewTicker(m.cfg.PollInterval)
	defer ticker.Stop()
	waiting := false
	for {
		m.sweep()
		count, err := m.reconcile(ctx)
		if err != nil {
			m.logger.Error("failed to read attachments", "error", err)
		} else if count == 0 && !waiting {
			m.logger.Info("not joined to any instance yet; waiting for `downloader join` or AIRTROVE_URL + NODE_TOKEN")
			waiting = true
		} else if count > 0 {
			waiting = false
		}
		select {
		case <-ctx.Done():
			m.wg.Wait()
			m.sweep()
			return nil
		case <-ticker.C:
		case <-m.nudge:
		}
	}
}

func (m *Manager) Nudge() {
	select {
	case m.nudge <- struct{}{}:
	default:
	}
}

func (m *Manager) Usage() []TaskUsage {
	m.mu.Lock()
	running := make([]*session, 0, len(m.running))
	for _, s := range m.running {
		running = append(running, s)
	}
	m.mu.Unlock()
	var out []TaskUsage
	for _, s := range running {
		for _, task := range s.runner.Usage() {
			out = append(out, TaskUsage{Attachment: s.target.Attachment, TaskUsage: task})
		}
	}
	return out
}

func (m *Manager) Downloads() []aria2.Download {
	var out []aria2.Download
	for _, s := range m.sessions() {
		out = append(out, s.runner.Downloads()...)
	}
	return out
}

func (m *Manager) StoppedTotal() int {
	total := 0
	for _, s := range m.sessions() {
		total += s.runner.StoppedTotal()
	}
	return total
}

func (m *Manager) DownloadDir() string {
	return m.cfg.DownloadDir
}

func (m *Manager) MaxConcurrentTasks() int {
	return m.gate.Cap()
}

func (m *Manager) Disk() (aria2.Disk, bool) {
	disk, err := aria2.DiskOf(m.cfg.DownloadDir)
	if err != nil {
		m.logger.Warn("cannot read the download directory's disk", "dir", m.cfg.DownloadDir, "error", err)
		return aria2.Disk{}, false
	}
	return disk, true
}

func (m *Manager) sessions() []*session {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*session, 0, len(m.running))
	for _, s := range m.running {
		out = append(out, s)
	}
	slices.SortFunc(out, func(a, b *session) int { return strings.Compare(a.target.Key, b.target.Key) })
	return out
}

var ErrUnknownAttachment = errors.New("no session for this attachment")

func (m *Manager) Claim(ctx context.Context, attachmentID, downloadID string) error {
	s := m.byAttachmentID(attachmentID)
	if s == nil {
		return ErrUnknownAttachment
	}
	return s.runner.Claim(ctx, downloadID)
}

func (m *Manager) Abort(attachmentID, downloadID, reason string) bool {
	if attachmentID == "" {
		return false
	}
	m.mu.Lock()
	for _, s := range m.running {
		a := s.target.Attachment
		if a.Source != node.SourceCloud || a.AttachmentID != attachmentID {
			continue
		}
		select {
		case <-s.done:
			continue
		default:
		}
		if s.stopping {
			continue
		}
		m.mu.Unlock()
		return s.runner.Abort(downloadID, reason)
	}
	if items, err := m.cfg.Attachments.List(); err == nil {
		for _, item := range items {
			if item.Source == node.SourceCloud && item.AttachmentID == attachmentID {
				m.heldAborts[attachmentID] = append(m.heldAborts[attachmentID], heldAbort{downloadID: downloadID, reason: reason})
				m.mu.Unlock()
				return true
			}
		}
	}
	m.mu.Unlock()
	return false
}

func (m *Manager) takeHeldAborts(attachment node.Attachment) []heldAbort {
	if attachment.Source != node.SourceCloud || attachment.AttachmentID == "" {
		return nil
	}
	held := m.heldAborts[attachment.AttachmentID]
	delete(m.heldAborts, attachment.AttachmentID)
	return held
}

func (m *Manager) Detach(attachmentID string) (bool, error) {
	s := m.byAttachmentID(attachmentID)
	if s != nil {
		s.runner.Detach()
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.heldAborts, attachmentID)
	items, err := m.cfg.Attachments.List()
	if err != nil {
		return false, err
	}
	var detached, kept []node.Attachment
	for _, item := range items {
		if attachmentID != "" && item.AttachmentID == attachmentID && item.Source == node.SourceCloud {
			detached = append(detached, item)
			continue
		}
		kept = append(kept, item)
	}
	var keys []string
	if s != nil {
		keys = append(keys, s.target.Key)
	}
	for _, item := range detached {
		keys = append(keys, attachmentKeys(item)...)
	}
	m.recordDetached(keys, kept)
	for _, item := range detached {
		if err := m.cfg.Attachments.Drop(item); err != nil {
			return true, err
		}
	}
	if s != nil {
		s.stopping = true
		s.cancel()
	}
	m.Nudge()
	return len(detached) > 0 || s != nil, nil
}

func (m *Manager) recordDetached(keys []string, kept []node.Attachment) bool {
	inUse := make(map[string]bool, len(kept))
	for _, item := range kept {
		inUse[AttachmentKey(item.InstanceURL, item.DownloaderID)] = true
	}
	set := make(map[string]bool, len(keys))
	for _, key := range keys {
		if inUse[key] {
			continue
		}
		set[key] = true
	}
	added := make([]string, 0, len(set))
	for key := range set {
		added = append(added, key)
	}
	slices.Sort(added)
	for _, key := range added {
		if p := m.pending[key]; p != nil {
			p.logged = false
		} else {
			m.pending[key] = &pendingDetach{}
		}
	}
	if len(added) > 0 {
		if err := m.cfg.Attachments.AddDetached(added...); err != nil {
			m.logger.Error("failed to record the detached attachment's directory", "error", err)
		}
	}
	return len(added) > 0
}

func attachmentKeys(item node.Attachment) []string {
	keys := make([]string, 0, 1+len(item.Replaced))
	keys = append(keys, AttachmentKey(item.InstanceURL, item.DownloaderID))
	for _, id := range item.Replaced {
		keys = append(keys, AttachmentKey(item.InstanceURL, id))
	}
	return keys
}

func (m *Manager) byAttachmentID(attachmentID string) *session {
	if attachmentID == "" {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.running {
		if a := s.target.Attachment; a.Source == node.SourceCloud && a.AttachmentID == attachmentID {
			return s
		}
	}
	return nil
}

func (m *Manager) Running() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	keys := make([]string, 0, len(m.running))
	for key, s := range m.running {
		select {
		case <-s.done:
		default:
			keys = append(keys, key)
		}
	}
	return keys
}

func (m *Manager) Busy() bool {
	m.mu.Lock()
	sessions := make([]*session, 0, len(m.running))
	for _, s := range m.running {
		sessions = append(sessions, s)
	}
	m.mu.Unlock()
	for _, s := range sessions {
		if s.runner.Busy() {
			return true
		}
	}
	return false
}

func (m *Manager) reconcile(ctx context.Context) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	items, err := m.cfg.Attachments.List()
	if err != nil {
		return 0, err
	}
	targets := targetsOf(m.cfg.Key, items)
	for key, s := range m.running {
		select {
		case <-s.done:
			delete(m.running, key)
			continue
		default:
		}
		if s.stopping {
			continue
		}
		if target, ok := targets[key]; !ok || identity(target) != s.identity {
			m.logger.Info("attachment removed or replaced; stopping its session", "instance", s.target.InstanceURL, "session", key)
			s.stopping = true
			s.cancel()
		}
	}
	for key, refusedIdentity := range m.refused {
		if target, ok := targets[key]; !ok || identity(target) != refusedIdentity {
			delete(m.refused, key)
		}
	}
	inUse := make(map[string]bool, len(items))
	for _, item := range items {
		inUse[AttachmentKey(item.InstanceURL, item.DownloaderID)] = true
	}
	var replaced []string
	for _, item := range items {
		for _, id := range item.Replaced {
			key := AttachmentKey(item.InstanceURL, id)
			if m.pending[key] != nil || inUse[key] || slices.Contains(replaced, key) {
				continue
			}
			if m.running[key] == nil {
				if _, err := os.Lstat(filepath.Join(m.cfg.DownloadDir, key)); errors.Is(err, fs.ErrNotExist) {
					continue
				}
			}
			replaced = append(replaced, key)
		}
	}
	if m.recordDetached(replaced, items) {
		m.Nudge()
	}
	for key, target := range targets {
		if _, ok := m.running[key]; ok {
			continue
		}
		if _, ok := m.refused[key]; ok {
			continue
		}
		if p, ok := m.pending[key]; ok && !p.swept {
			continue
		}
		m.start(ctx, target)
	}
	return len(targets), nil
}

func (m *Manager) targets() (map[string]Target, error) {
	items, err := m.cfg.Attachments.List()
	if err != nil {
		return nil, err
	}
	return targetsOf(m.cfg.Key, items), nil
}

func targetsOf(key *node.Key, items []node.Attachment) map[string]Target {
	targets := make(map[string]Target, len(items))
	for _, item := range items {
		target := AttachmentTarget(key, item)
		targets[target.Key] = target
	}
	return targets
}

func (m *Manager) start(parent context.Context, target Target) {
	if _, ok := m.pending[target.Key]; ok {
		delete(m.pending, target.Key)
		if err := m.cfg.Attachments.ClearDetached(target.Key); err != nil {
			m.logger.Error("failed to clear the detached attachment's record", "key", target.Key, "error", err)
		}
	}
	ctx, cancel := context.WithCancel(parent)
	log := m.logger.With("instance", target.InstanceURL, "session", target.Key)
	lanSub := target.Attachment.DownloaderID + ":" + m.cfg.Key.Thumbprint()
	runnerCfg := runner.Config{
		DownloadDir:   filepath.Join(m.cfg.DownloadDir, target.Key),
		Scope:         target.Key,
		Version:       m.cfg.AgentVersion,
		PartSizeBytes: m.cfg.PartSizeBytes,
		Logger:        log,
		Stream:        m.cfg.Stream,
		ClaimsOnly:    target.Source == node.SourceCloud,
		Gate:          m.gate,
		Lan:           m.cfg.Lan,
		LanSub:        lanSub,
	}
	s := &session{target: target, identity: identity(target), cancel: cancel, done: make(chan struct{})}
	s.reports = hashcache.NewReporter(hashcache.Config{
		Dir:    filepath.Join(m.cfg.ReportsDir, target.Key),
		Key:    m.cfg.Key,
		Logger: log,
	})
	runnerCfg.HashReports = s.reports
	attachment := target.Attachment
	if m.cfg.OnTaskEnd != nil {
		runnerCfg.OnTaskEnd = func(end runner.TaskEnd) { m.cfg.OnTaskEnd(attachment, end) }
	}
	runnerCfg.OnNotify = m.cfg.OnNotify
	if m.cfg.OnReleased != nil {
		runnerCfg.OnReleased = func(downloadID, reason string) { m.cfg.OnReleased(attachment, downloadID, reason) }
	}
	s.runner = runner.New(runnerCfg, m.cfg.Engine, m.cfg.Uploader)
	m.running[target.Key] = s
	held := m.takeHeldAborts(attachment)
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer func() {
			close(s.done)
			m.mu.Lock()
			stopping := s.stopping
			m.mu.Unlock()
			if stopping {
				m.Nudge()
			}
		}()
		defer cancel()
		for _, abort := range held {
			s.runner.Abort(abort.downloadID, abort.reason)
		}
		m.serve(ctx, s, log)
		m.discardReports(s, log)
	}()
}

func (m *Manager) discardReports(s *session, log *slog.Logger) {
	targets, err := m.targets()
	if err == nil {
		if _, kept := targets[s.target.Key]; kept {
			return
		}
		err = s.reports.Discard()
	}
	if err != nil {
		log.Warn("cannot drop the hash reports of a removed attachment", "error", err)
	}
}

type sessionHandler struct {
	*runner.Runner
	reports *hashcache.Reporter
}

func (h sessionHandler) OnWelcome(ctx context.Context, msg protocol.HubWelcome) {
	h.Runner.OnWelcome(ctx, msg)
	h.reports.OnWelcome()
}

func (h sessionHandler) OnPermitResult(_ context.Context, msg protocol.PermitResult) {
	h.reports.OnPermit(msg)
}

func (m *Manager) serve(ctx context.Context, s *session, log *slog.Logger) {
	target := s.target
	taskRunner := s.runner
	defer taskRunner.DropPaused()
	defer taskRunner.Wait()

	clientCfg := wsclient.Config{
		SessionURL:   target.SessionURL,
		Authorize:    target.Authorize,
		AgentVersion: m.cfg.AgentVersion,
		AgentCommit:  m.cfg.AgentCommit,
		PingInterval: m.cfg.PingInterval,
		Logger:       log,
	}
	if m.cfg.Lan != nil {
		lanSub := target.Attachment.DownloaderID + ":" + m.cfg.Key.Thumbprint()
		if linkURL, err := lanserve.DeriveLanLinkURL(target.SessionURL, target.Attachment.DownloaderID); err == nil {
			key := m.cfg.Key
			m.cfg.Lan.RegisterSession(lanSub, lanserve.SessionAuth{
				LinkURL: linkURL,
				SignPOST: func(targetURL string) (http.Header, error) {
					proof, err := key.Proof(http.MethodPost, targetURL, time.Now())
					if err != nil {
						return nil, err
					}
					header := http.Header{}
					header.Set("DPoP", proof)
					return header, nil
				},
			})
			defer m.cfg.Lan.UnregisterSession(lanSub)
		} else {
			m.cfg.Lan.RegisterSub(lanSub)
		}
		clientCfg.Capabilities = []string{
			protocol.SourceTypeMagnet,
			protocol.SourceTypeTorrentURL,
			protocol.SourceTypeHTTP,
			"multipart_upload",
			"content_range_upload",
			lanserve.CapabilityName,
		}
	}
	if m.cfg.Client != nil {
		m.cfg.Client(&clientCfg)
	}
	client, err := wsclient.New(clientCfg, sessionHandler{Runner: taskRunner, reports: s.reports})
	if err != nil {
		log.Error("failed to initialize wsclient", "error", err)
		return
	}
	taskRunner.SetSender(client)
	log.Info("connecting", "sessionUrl", target.SessionURL, "source", target.Source)

	reporting, stopReporting := context.WithCancel(ctx)
	defer stopReporting()
	m.wg.Go(func() {
		s.reports.Run(reporting, func(ctx context.Context) error {
			return client.SendJSON(ctx, protocol.PermitRequest{Type: protocol.TypePermitRequest})
		})
	})

	err = client.Run(ctx)
	if ctx.Err() != nil {
		return
	}
	if errors.Is(err, wsclient.ErrSessionRefused) {
		m.refuse(s, wsclient.RefusedStatus(err), log)
		return
	}
	log.Error("session stopped", "error", err)
}

func (m *Manager) refuse(s *session, status int, log *slog.Logger) {
	m.markRefused(s)
	attachment := s.target.Attachment
	log.Error("the instance refused this node; dropping the attachment", "downloaderId", attachment.DownloaderID, "status", status)
	m.mu.Lock()
	items, err := m.cfg.Attachments.List()
	if err != nil {
		m.mu.Unlock()
		log.Error("failed to drop the attachment", "error", err)
		return
	}
	var kept []node.Attachment
	var keys []string
	for _, item := range items {
		if !item.SameAs(attachment) {
			kept = append(kept, item)
			continue
		}
		keys = append(keys, attachmentKeys(item)...)
	}
	if len(keys) == 0 {
		keys = []string{AttachmentKey(attachment.InstanceURL, attachment.DownloaderID)}
	}
	m.recordDetached(keys, kept)
	err = m.cfg.Attachments.Drop(attachment)
	m.mu.Unlock()
	if err != nil {
		log.Error("failed to drop the attachment", "error", err)
		return
	}
	m.Nudge()
	if m.cfg.OnRevoked != nil {
		m.cfg.OnRevoked(attachment, status)
	}
}

func (m *Manager) markRefused(s *session) {
	m.mu.Lock()
	m.refused[s.target.Key] = s.identity
	m.mu.Unlock()
}

func (m *Manager) sweep() {
	m.mu.Lock()
	keys := make([]string, 0, len(m.pending))
	for key := range m.pending {
		if s := m.running[key]; s != nil {
			select {
			case <-s.done:
			default:
				continue
			}
		}
		keys = append(keys, key)
	}
	m.mu.Unlock()
	for _, key := range keys {
		m.sweepDetached(key)
	}
}

func (m *Manager) sweepDetached(key string) {
	if !plainDirName(key) {
		m.logger.Warn("ignoring a detached attachment key that is not a plain directory name", "key", key)
		m.clearPending(key)
		return
	}
	dir := filepath.Join(m.cfg.DownloadDir, key)
	info, err := os.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		m.clearPending(key)
		return
	}
	if err != nil {
		m.pendingFailed(key, err)
		return
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		if err := os.Remove(dir); err != nil {
			m.pendingFailed(key, err)
			return
		}
		m.clearPending(key)
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		m.pendingFailed(key, err)
		return
	}
	held := false
	for _, entry := range entries {
		if entry.IsDir() && m.holds(key+"/"+entry.Name()) {
			held = true
			continue
		}
		if err := os.RemoveAll(filepath.Join(dir, entry.Name())); err != nil {
			m.pendingFailed(key, err)
			return
		}
	}
	if held {
		m.markSwept(key)
		return
	}
	if err := os.Remove(dir); err != nil && !errors.Is(err, fs.ErrNotExist) {
		m.pendingFailed(key, err)
		return
	}
	m.clearPending(key)
}

func (m *Manager) holds(engineID string) bool {
	return m.cfg.Holds != nil && m.cfg.Holds(engineID)
}

func (m *Manager) clearPending(key string) {
	m.mu.Lock()
	delete(m.pending, key)
	m.mu.Unlock()
	if err := m.cfg.Attachments.ClearDetached(key); err != nil {
		m.logger.Error("failed to clear the detached attachment's record", "key", key, "error", err)
	}
}

func (m *Manager) markSwept(key string) {
	m.mu.Lock()
	if p := m.pending[key]; p != nil {
		p.swept = true
	}
	m.mu.Unlock()
}

func (m *Manager) pendingFailed(key string, err error) {
	m.mu.Lock()
	p := m.pending[key]
	log := false
	if p != nil {
		p.swept = true
		if !p.logged {
			p.logged = true
			log = true
		}
	}
	m.mu.Unlock()
	if log {
		m.logger.Error("failed to remove a detached attachment's directory", "key", key, "error", err)
	}
}

func plainDirName(key string) bool {
	if key == "" || key == "." || key == ".." || filepath.IsAbs(key) || strings.HasPrefix(key, ".") {
		return false
	}
	return !strings.ContainsAny(key, `/\`)
}

func AttachmentTarget(key *node.Key, attachment node.Attachment) Target {
	return Target{
		Key:         AttachmentKey(attachment.InstanceURL, attachment.DownloaderID),
		SessionURL:  attachment.SessionURL,
		InstanceURL: attachment.InstanceURL,
		Source:      attachment.Source,
		Attachment:  attachment,
		Authorize: func(context.Context) (http.Header, error) {
			proof, err := key.Proof(http.MethodGet, attachment.SessionURL, time.Now())
			if err != nil {
				return nil, err
			}
			header := http.Header{}
			header.Set("DPoP", proof)
			return header, nil
		},
	}
}

func AttachmentKey(instanceURL, downloaderID string) string {
	return safeName(instanceKey(instanceURL)) + "_" + safeName(downloaderID)
}

func identity(target Target) string {
	return target.SessionURL + "\n" + target.Attachment.DownloaderID
}

func instanceKey(instanceURL string) string {
	u := strings.ToLower(strings.TrimSpace(instanceURL))
	if _, rest, ok := strings.Cut(u, "://"); ok {
		u = rest
	}
	return strings.TrimRight(u, "/")
}

func safeName(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '.':
			b.WriteRune(r)
		default:
			b.WriteByte('-')
		}
	}
	name := strings.TrimLeft(b.String(), ".")
	if name == "" {
		return "-"
	}
	return name
}
