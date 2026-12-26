package runner

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/aria2"
	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/lanserve"
	"github.com/bonaysoft/airtrove/downloader/internal/mediatags"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
	"github.com/bonaysoft/airtrove/downloader/internal/uploader"
)

type Sender interface {
	SendJSON(ctx context.Context, msg any) error
}

type DownloadEngine interface {
	Download(ctx context.Context, req engine.DownloadRequest, cb engine.Callbacks) (*engine.DownloadResult, error)
	Release(sourceType, downloadID, dir string, archived bool)
	Pause(sourceType, downloadID, dir string)
	Detail(sourceType, downloadID string) (engine.Detail, bool)
}

type DirectUploader interface {
	OpenUploadChallenge(ctx context.Context, challengeURL, token string) (*protocol.UploadChallenge, error)
	SubmitManifest(ctx context.Context, manifestURL, token, ticket string, files []protocol.ManifestFile) ([]protocol.ManifestEntry, error)
	Transfer(ctx context.Context, req uploader.UploadRequest, session *protocol.UploadSession) (*uploader.UploadResult, error)
}

type Config struct {
	DownloadDir   string
	Scope         string
	Version       string
	PartSizeBytes int64
	Logger        *slog.Logger
	Stream        StreamEngine
	HTTPClient    *http.Client
	OnTaskEnd     func(end TaskEnd)
	OnNotify      func(notification protocol.RpcNotification)
	HashReports   HashReports

	ClaimsOnly   bool
	OnReleased   func(downloadID, reason string)
	ClaimTimeout time.Duration
	Gate         *Gate
	Lan          *lanserve.Server
	LanSub       string
}

const (
	defaultClaimTimeout = 30 * time.Second
	keptStoppedTasks    = 100
)

type TaskEnd struct {
	DownloadID string
	Usage      Usage
	Paused     bool
}

type Usage struct {
	DownloadedBytes int64
	UploadedBytes   int64
	TotalBytes      int64
}

type TaskUsage struct {
	DownloadID string
	Usage      Usage
}

type meter struct {
	mu          sync.Mutex
	downloaded  int64
	total       int64
	storageDone int64
	storageFile int64
	stream      int64
}

func (m *meter) observeDownload(downloaded, total int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.downloaded = max(m.downloaded, downloaded)
	if total > 0 {
		m.total = total
	}
}

func (m *meter) observeStorageFile(uploaded int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.storageFile = max(m.storageFile, uploaded)
}

func (m *meter) finishStorageFile(sent int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.storageDone += max(sent, m.storageFile)
	m.storageFile = 0
}

func (m *meter) addStream(n int64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stream += n
}

func meterFrom(u Usage) *meter {
	return &meter{downloaded: u.DownloadedBytes, total: u.TotalBytes, storageDone: u.UploadedBytes}
}

func (m *meter) snapshot() Usage {
	m.mu.Lock()
	defer m.mu.Unlock()
	return Usage{
		DownloadedBytes: m.downloaded,
		UploadedBytes:   m.storageDone + m.storageFile + m.stream,
		TotalBytes:      m.total,
	}
}

type activeTask struct {
	seq      int
	assign   protocol.TaskAssign
	waiting  bool
	speed    int64
	detail   *engine.Detail
	outcome  *stoppedTask
	cancel   context.CancelFunc
	canceled bool
	aborted  bool
	paused   bool
	kept     bool
	reason   string
	stream   *streamer
	want     *streamWant
	usage    *meter
}

type pausedTask struct {
	seq    int
	assign protocol.TaskAssign
	usage  Usage
	detail *engine.Detail
}

type stoppedTask struct {
	seq     int
	assign  protocol.TaskAssign
	status  protocol.Aria2StatusStatus
	message string
	usage   Usage
	detail  *engine.Detail
}

type Runner struct {
	cfg      Config
	engine   DownloadEngine
	uploader DirectUploader
	sender   Sender
	logger   *slog.Logger

	mu            sync.Mutex
	active        map[string]*activeTask
	paused        map[string]*pausedTask
	claims        map[string]*time.Timer
	releasing     map[string]chan struct{}
	pendingAborts map[string]protocol.TaskControl
	lastProgress  map[string]aria2.Progress
	instance      protocol.ProtocolVersion
	stopped       []stoppedTask
	stoppedTotal  int
	seq           int
	rpc           *aria2.Server
	detached      bool
	executing     int
	flushMu       sync.Mutex
	wg            sync.WaitGroup
}

func New(cfg Config, eng DownloadEngine, up DirectUploader) *Runner {
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 2 * time.Minute}
	}
	if cfg.ClaimTimeout <= 0 {
		cfg.ClaimTimeout = defaultClaimTimeout
	}
	r := &Runner{
		cfg:           cfg,
		engine:        eng,
		uploader:      up,
		logger:        logger,
		active:        make(map[string]*activeTask),
		paused:        make(map[string]*pausedTask),
		claims:        make(map[string]*time.Timer),
		releasing:     make(map[string]chan struct{}),
		pendingAborts: make(map[string]protocol.TaskControl),
		lastProgress:  make(map[string]aria2.Progress),
	}
	r.rpc = &aria2.Server{Source: r, Version: cfg.Version, SessionID: aria2.GID(cfg.Scope)}
	if cfg.Lan != nil {
		r.rpc.LanResolve = func(params []json.RawMessage) (any, *aria2.Error) {
			if len(params) < 1 {
				return nil, &aria2.Error{Code: 1, Message: "missing resolve request"}
			}
			var req lanserve.ResolveRequest
			if err := json.Unmarshal(params[0], &req); err != nil {
				return nil, &aria2.Error{Code: 1, Message: fmt.Sprintf("invalid resolve request: %v", err)}
			}
			return cfg.Lan.Resolve(cfg.LanSub, req), nil
		}
		r.rpc.LanPrefetch = func(params []json.RawMessage) (any, *aria2.Error) {
			if len(params) < 1 {
				return nil, &aria2.Error{Code: 1, Message: "missing prefetch request"}
			}
			var req lanserve.PrefetchRequest
			if err := json.Unmarshal(params[0], &req); err != nil {
				return nil, &aria2.Error{Code: 1, Message: fmt.Sprintf("invalid prefetch request: %v", err)}
			}
			return cfg.Lan.EnqueuePrefetch(cfg.LanSub, req), nil
		}
		r.rpc.LanCacheStatus = func(_ []json.RawMessage) (any, *aria2.Error) {
			return cfg.Lan.CacheStatus(), nil
		}
		r.rpc.LanPrefetchCancel = func(params []json.RawMessage) (any, *aria2.Error) {
			var req lanserve.CancelRequest
			if len(params) >= 1 {
				if err := json.Unmarshal(params[0], &req); err != nil {
					return nil, &aria2.Error{Code: 1, Message: fmt.Sprintf("invalid cancel request: %v", err)}
				}
			}
			return cfg.Lan.CancelPrefetch(req), nil
		}
	}
	return r
}

func (r *Runner) SetSender(sender Sender) {
	r.mu.Lock()
	r.sender = sender
	r.mu.Unlock()
}

func (r *Runner) Wait() {
	r.wg.Wait()
}

func (r *Runner) OnWelcome(ctx context.Context, msg protocol.HubWelcome) {
	r.logger.Info("session active", "downloaderId", msg.DownloaderID)
	r.mu.Lock()
	clear(r.lastProgress)
	r.instance = msg.ProtocolVersion
	r.mu.Unlock()
	r.flushPendingAborts(ctx)
}

func (r *Runner) OnTaskAssign(ctx context.Context, assign protocol.TaskAssign) {
	if !plainName(assign.DownloadID) {
		return
	}
	r.mu.Lock()
	for {
		if r.cfg.ClaimsOnly && r.claims[assign.DownloadID] == nil {
			r.mu.Unlock()
			r.logger.Warn("refusing a task this node did not claim", "downloadId", assign.DownloadID)
			r.emit(ctx, protocol.TaskFailed{
				Type:       protocol.TypeTaskFailed,
				DownloadID: assign.DownloadID,
				Error:      protocol.FailedNotClaimed,
				Reason:     protocol.FailedNotClaimed,
				Code:       protocol.FailureCodeNotClaimed,
			})
			return
		}
		done := r.releasing[assign.DownloadID]
		if done == nil {
			break
		}
		r.mu.Unlock()
		<-done
		r.mu.Lock()
	}
	if r.cfg.ClaimsOnly {
		claim := r.claims[assign.DownloadID]
		claim.Stop()
		delete(r.claims, assign.DownloadID)
	}
	kept := r.paused[assign.DownloadID]
	delete(r.paused, assign.DownloadID)
	usage := Usage{}
	if kept != nil {
		usage = kept.usage
	}
	if _, exists := r.active[assign.DownloadID]; exists {
		r.mu.Unlock()
		r.logger.Info("ignoring duplicate task.assign for active download", "downloadId", assign.DownloadID)
		return
	}
	taskCtx, cancel := context.WithCancel(ctx)
	seq := r.seq
	if stopped := r.forgetStopped(assign.DownloadID); stopped >= 0 {
		seq = stopped
	} else {
		r.seq++
	}
	state := &activeTask{seq: seq, assign: assign, waiting: true, cancel: cancel, usage: meterFrom(usage)}
	r.active[assign.DownloadID] = state
	r.wg.Add(1)
	r.mu.Unlock()

	go func() {
		defer r.wg.Done()
		paused := r.run(taskCtx, assign, state, kept != nil)
		cancel()
		end := TaskEnd{DownloadID: assign.DownloadID, Usage: state.usage.snapshot(), Paused: paused}
		r.mu.Lock()
		delete(r.active, assign.DownloadID)
		delete(r.lastProgress, assign.DownloadID)
		if paused {
			r.paused[assign.DownloadID] = &pausedTask{seq: state.seq, assign: assign, usage: end.Usage, detail: idle(state.detail)}
		}
		outcome := state.outcome
		if outcome != nil {
			outcome.seq, outcome.assign, outcome.usage, outcome.detail = state.seq, assign, end.Usage, idle(state.detail)
			r.keepStopped(*outcome)
		}
		r.mu.Unlock()
		if paused {
			r.logger.Info("task paused", "downloadId", assign.DownloadID)
			r.emit(context.Background(), protocol.TaskControl{Type: protocol.TypeTaskPaused, DownloadID: assign.DownloadID})
			r.notify(aria2.OnDownloadPause, assign.DownloadID)
		}
		if outcome != nil {
			r.notify(stopNotification(outcome.status), assign.DownloadID)
		}
		if r.cfg.OnTaskEnd != nil {
			r.cfg.OnTaskEnd(end)
		}
	}()
}

func (r *Runner) Claim(ctx context.Context, downloadID string) error {
	r.mu.Lock()
	if _, running := r.active[downloadID]; running {
		r.mu.Unlock()
		return nil
	}
	if previous := r.claims[downloadID]; previous != nil {
		previous.Stop()
	}
	r.claims[downloadID] = time.AfterFunc(r.cfg.ClaimTimeout, func() {
		if r.dropClaim(downloadID) {
			r.logger.Warn("the instance did not answer a claim", "downloadId", downloadID)
			r.released(downloadID, protocol.ReleasedClaimTimeout)
		}
	})
	sender := r.sender
	r.mu.Unlock()
	err := errors.New("no session")
	if sender != nil {
		err = sender.SendJSON(ctx, protocol.TaskControl{Type: protocol.TypeTaskClaim, DownloadID: downloadID})
	}
	if err != nil {
		r.dropClaim(downloadID)
		return err
	}
	return nil
}

func (r *Runner) OnTaskRefused(_ context.Context, msg protocol.TaskControl) {
	if !r.dropClaim(msg.DownloadID) {
		return
	}
	r.logger.Info("the instance refused a claim", "downloadId", msg.DownloadID, "reason", msg.Reason)
	r.released(msg.DownloadID, protocol.ReleasedRefused)
}

func (r *Runner) released(downloadID, reason string) {
	if r.cfg.OnReleased != nil {
		r.cfg.OnReleased(downloadID, reason)
	}
}

func (r *Runner) dropClaim(downloadID string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	timer := r.claims[downloadID]
	if timer == nil {
		return false
	}
	timer.Stop()
	delete(r.claims, downloadID)
	return true
}

func (r *Runner) OnTaskPause(ctx context.Context, msg protocol.TaskControl) {
	r.mu.Lock()
	state, running := r.active[msg.DownloadID]
	if running {
		state.paused = true
	}
	_, kept := r.paused[msg.DownloadID]
	r.mu.Unlock()
	switch {
	case running:
		r.logger.Info("pausing task", "downloadId", msg.DownloadID)
		state.cancel()
	case kept:
		r.emit(ctx, protocol.TaskControl{Type: protocol.TypeTaskPaused, DownloadID: msg.DownloadID})
	}
}

func (r *Runner) OnTaskCancel(_ context.Context, ctrl protocol.TaskControl) {
	r.cancelTask(ctrl.DownloadID, false, ctrl.Reason)
}

func (r *Runner) OnTaskAbort(_ context.Context, ctrl protocol.TaskControl) {
	r.cancelTask(ctrl.DownloadID, true, ctrl.Reason)
}

func (r *Runner) Usage() []TaskUsage {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]TaskUsage, 0, len(r.active))
	for id, state := range r.active {
		out = append(out, TaskUsage{DownloadID: id, Usage: state.usage.snapshot()})
	}
	return out
}

func (r *Runner) Abort(downloadID, reason string) bool {
	return r.cancelTask(downloadID, true, reason)
}

func (r *Runner) Detach() {
	r.mu.Lock()
	r.detached = true
	clear(r.pendingAborts)
	cancels := make([]context.CancelFunc, 0, len(r.active))
	for _, state := range r.active {
		cancels = append(cancels, state.cancel)
	}
	r.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
	r.DropPaused()
}

func (r *Runner) OnStreamWant(_ context.Context, msg protocol.StreamWant) {
	want := streamWant{readerID: msg.ReaderID, fileIdx: msg.FileIdx, offset: msg.Offset, length: msg.Length}
	r.mu.Lock()
	state, ok := r.active[msg.DownloadID]
	var s *streamer
	if ok {
		s = state.stream
		if s == nil {
			state.want = &want
		}
	}
	r.mu.Unlock()
	if s == nil {
		return
	}
	if err := s.want(want); err != nil {
		r.logger.Warn("cannot stream the wanted range", "downloadId", msg.DownloadID, "error", err)
	}
}

func (r *Runner) startStream(ctx context.Context, assign protocol.TaskAssign, state *activeTask) {
	if r.cfg.Stream == nil {
		return
	}
	uploadBaseURL, err := protocol.ResolveUploadBaseURL(assign)
	if err != nil {
		r.logger.Warn("cannot stream the task", "downloadId", assign.DownloadID, "error", err)
		return
	}
	log := r.logger.With("downloadId", assign.DownloadID, "stream", true)
	put := pieceUploader(r.cfg.HTTPClient, uploadBaseURL, assign.UploadToken)
	metered := func(ctx context.Context, piece int, data []byte) error {
		if err := put(ctx, piece, data); err != nil {
			return err
		}
		state.usage.addStream(int64(len(data)))
		return nil
	}
	s := newStreamer(r.engineID(assign.DownloadID), r.cfg.Stream, metered, log)
	r.mu.Lock()
	state.stream = s
	want := state.want
	state.want = nil
	r.mu.Unlock()
	if want == nil && assign.Stream != nil {
		want = &streamWant{fileIdx: assign.Stream.FileIdx}
	}
	go s.run(ctx)
	if want != nil {
		if err := s.want(*want); err != nil {
			log.Warn("cannot stream the wanted range", "error", err)
		}
	}
}

func plainName(id string) bool {
	if id == "" || id == "." || id == ".." || filepath.IsAbs(id) {
		return false
	}
	return !strings.ContainsAny(id, `/\`)
}

func (r *Runner) cancelTask(downloadID string, abort bool, reason string) bool {
	if !plainName(downloadID) {
		r.logger.Warn("refusing a task id that is not a plain name", "downloadId", downloadID, "abort", abort)
		return false
	}
	r.mu.Lock()
	kept := r.paused[downloadID]
	if kept != nil {
		delete(r.paused, downloadID)
		if abort {
			if claim := r.claims[downloadID]; claim != nil {
				claim.Stop()
				delete(r.claims, downloadID)
			}
		}
		r.keepStopped(stoppedTask{seq: kept.seq, assign: kept.assign, status: aria2.StatusRemoved, usage: kept.usage, detail: kept.detail})
		done := make(chan struct{})
		r.releasing[downloadID] = done
		r.mu.Unlock()
		r.release(kept.assign, false)
		r.mu.Lock()
		delete(r.releasing, downloadID)
		close(done)
		r.mu.Unlock()
		r.finishPaused(downloadID, kept, abort, reason)
		return true
	}
	state, ok := r.active[downloadID]
	if ok {
		if abort {
			state.aborted = true
		} else {
			state.canceled = true
		}
		state.reason = reason
		r.mu.Unlock()
		r.logger.Info("stopping task", "downloadId", downloadID, "abort", abort, "reason", reason)
		state.cancel()
		return true
	}
	claim := r.claims[downloadID]
	if r.isStopped(downloadID) && claim == nil {
		r.mu.Unlock()
		return false
	}
	if abort && claim != nil {
		claim.Stop()
		delete(r.claims, downloadID)
	}
	r.mu.Unlock()
	r.engine.Release("", r.engineID(downloadID), r.taskDir(downloadID), false)
	if abort {
		r.deliverAbort(downloadID, reason)
	}
	return true
}

func (r *Runner) isStopped(downloadID string) bool {
	for _, task := range r.stopped {
		if task.assign.DownloadID == downloadID {
			return true
		}
	}
	return false
}

func (r *Runner) finishPaused(downloadID string, kept *pausedTask, abort bool, reason string) {
	r.notify(aria2.OnDownloadStop, downloadID)
	r.logger.Info("ending paused task", "downloadId", downloadID, "abort", abort, "reason", reason)
	if abort {
		r.deliverAbort(downloadID, reason)
	} else {
		r.emit(context.Background(), protocol.TaskControl{Type: protocol.TypeTaskCancel, DownloadID: downloadID, Reason: reason})
	}
	if r.cfg.OnTaskEnd != nil {
		r.cfg.OnTaskEnd(TaskEnd{DownloadID: downloadID, Usage: kept.usage})
	}
}

func (r *Runner) DropPaused() {
	r.mu.Lock()
	kept := r.paused
	r.paused = make(map[string]*pausedTask)
	r.mu.Unlock()
	for id, task := range kept {
		r.release(task.assign, false)
		if r.cfg.OnTaskEnd != nil {
			r.cfg.OnTaskEnd(TaskEnd{DownloadID: id, Usage: task.usage})
		}
	}
}

func holdsData(dir string) bool {
	entries, err := os.ReadDir(dir)
	return err == nil && len(entries) > 0
}

func (r *Runner) taskDir(downloadID string) string {
	return filepath.Join(r.cfg.DownloadDir, downloadID)
}

func (r *Runner) release(assign protocol.TaskAssign, archived bool) {
	r.engine.Release(string(assign.Resource.SourceType), r.engineID(assign.DownloadID), r.taskDir(assign.DownloadID), archived)
}

func (r *Runner) engineID(downloadID string) string {
	if r.cfg.Scope == "" {
		return downloadID
	}
	return r.cfg.Scope + "/" + downloadID
}

func (r *Runner) run(ctx context.Context, assign protocol.TaskAssign, state *activeTask, resume bool) (paused bool) {
	if r.cfg.Gate == nil {
		return r.execute(ctx, assign, state, resume)
	}
	if !r.cfg.Gate.TryAcquire() {
		r.emitQueued(assign.DownloadID)
		if err := r.cfg.Gate.Acquire(ctx); err != nil {
			return r.handleTaskError(assign.DownloadID, state, err)
		}
	}
	defer r.cfg.Gate.Release()
	return r.execute(ctx, assign, state, resume)
}

func (r *Runner) emitQueued(downloadID string) {
	r.emit(context.Background(), r.progressFrame(aria2.Progress{
		DownloadID: downloadID,
		Stage:      protocol.DownloadProgressAirtroveStageQueued,
	}))
}

func (r *Runner) Busy() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.executing > 0
}

func (r *Runner) markBusy(delta int) {
	r.mu.Lock()
	r.executing += delta
	r.mu.Unlock()
}

func (r *Runner) execute(ctx context.Context, assign protocol.TaskAssign, state *activeTask, resume bool) (paused bool) {
	r.markBusy(1)
	defer r.markBusy(-1)
	taskDir := r.taskDir(assign.DownloadID)
	engineID := r.engineID(assign.DownloadID)
	archived := false
	r.mu.Lock()
	state.waiting = false
	r.mu.Unlock()
	r.notify(aria2.OnDownloadStart, assign.DownloadID)
	defer func() {
		detail, held := r.engine.Detail(string(assign.Resource.SourceType), engineID)
		r.mu.Lock()
		// [spec: downloads/tasks/routing/restart-keeps-data]
		kept := state.kept && !archived
		if held {
			state.detail = &detail
		}
		if archived {
			state.outcome = &stoppedTask{status: aria2.StatusComplete}
		}
		r.mu.Unlock()
		if paused || kept {
			r.engine.Pause(string(assign.Resource.SourceType), engineID, taskDir)
			return
		}
		r.release(assign, archived)
	}()
	streamCtx, stopStream := context.WithCancel(ctx)
	defer stopStream()

	// [spec: downloads/tasks/routing/restart-keeps-data]
	if !resume && holdsData(taskDir) {
		resume = true
	}
	r.logger.Info("starting task",
		"downloadId", assign.DownloadID,
		"sourceType", string(assign.Resource.SourceType),
		"resume", resume,
	)

	dlResult, err := r.engine.Download(ctx, engine.DownloadRequest{
		DownloadID: engineID,
		SourceType: string(assign.Resource.SourceType),
		URI:        assign.Resource.URI,
		Dir:        taskDir,
		Resume:     resume,
	}, engine.Callbacks{
		OnMetadata: func(meta engine.Metadata) {
			files := make([]protocol.TorrentFile, 0, len(meta.Files))
			for _, f := range meta.Files {
				files = append(files, protocol.TorrentFile{Index: f.Index, Path: f.Path, Offset: f.Offset, Length: f.Length})
			}
			state.usage.observeDownload(0, meta.TotalBytes)
			r.emit(ctx, protocol.TaskMetadata{
				Type:        protocol.TypeTaskMetadata,
				DownloadID:  assign.DownloadID,
				InfoHash:    meta.InfoHash,
				TotalBytes:  meta.TotalBytes,
				Name:        meta.Name,
				PieceLength: meta.PieceLength,
				PieceCount:  meta.PieceCount,
				Files:       files,
			})
			if meta.PieceCount > 0 {
				r.startStream(streamCtx, assign, state)
			}
		},
		OnProgress: func(p engine.Progress) {
			state.usage.observeDownload(p.DownloadedBytes, p.TotalBytes)
			r.mu.Lock()
			state.speed = p.DownloadBps
			r.mu.Unlock()
			progress := aria2.Progress{
				DownloadID:      assign.DownloadID,
				Stage:           protocol.DownloadProgressAirtroveStageDownloading,
				CompletedLength: p.DownloadedBytes,
				TotalLength:     p.TotalBytes,
				DownloadSpeed:   p.DownloadBps,
			}
			r.observePeers(assign, &progress)
			r.emitProgress(ctx, progress)
		},
	})
	if err != nil {
		return r.handleTaskError(assign.DownloadID, state, fmt.Errorf("download: %w", err))
	}
	state.usage.observeDownload(dlResult.TotalBytes, dlResult.TotalBytes)
	r.mu.Lock()
	state.speed = 0
	r.mu.Unlock()
	if assign.Resource.SourceType != protocol.SourceTypeHTTP {
		r.notify(aria2.OnBtDownloadComplete, assign.DownloadID)
	}

	uploadBaseURL, err := protocol.ResolveUploadBaseURL(assign)
	if err != nil {
		return r.handleTaskError(assign.DownloadID, state, err)
	}
	if err := r.archive(ctx, assign, uploadBaseURL, taskDir, dlResult, state.usage); err != nil {
		return r.handleTaskError(assign.DownloadID, state, fmt.Errorf("upload: %w", &storageError{err}))
	}
	archived = true
	r.logger.Info("task completed", "downloadId", assign.DownloadID)
	return false
}

// [spec: storages/aliyundrive-rapid-upload]
func (r *Runner) proveContent(ctx context.Context, assign protocol.TaskAssign, local map[string]string, sets hashSets, files []protocol.ManifestFile) (string, error) {
	if assign.UploadChallengeURL == "" {
		return "", nil
	}
	challenge, err := r.uploader.OpenUploadChallenge(ctx, assign.UploadChallengeURL, assign.UploadToken)
	if err != nil || challenge == nil {
		return "", err
	}
	for i := range files {
		if len(challenge.Algorithms) > 0 {
			hashes, err := uploader.DriveDigests(ctx, local[files[i].Path], files[i].SizeBytes, challenge, sets[files[i].Path])
			if err != nil {
				return "", err
			}
			files[i].Digests = hashes
			continue
		}
		hash, err := uploader.HashForChallenge(local[files[i].Path], files[i].SizeBytes, challenge.Seed, sets[files[i].Path])
		if err != nil {
			return "", err
		}
		files[i].ContentHash = hash
	}
	r.logger.Info("proved file contents for rapid upload", "downloadId", assign.DownloadID, "files", len(files))
	return challenge.Ticket, nil
}

func (r *Runner) archive(ctx context.Context, assign protocol.TaskAssign, uploadBaseURL, taskDir string, result *engine.DownloadResult, usage *meter) error {
	local := make(map[string]string, len(result.Files))
	files := make([]protocol.ManifestFile, 0, len(result.Files))
	for _, f := range result.Files {
		rel, err := filepath.Rel(taskDir, f.Path)
		if err != nil || !filepath.IsLocal(rel) {
			rel = filepath.Base(f.Path)
		}
		rel = filepath.ToSlash(rel)
		local[rel] = f.Path
		file := protocol.ManifestFile{Path: rel, SizeBytes: f.SizeBytes, FileIdx: f.FileIndex}
		if assign.AcceptsTags {
			facts := mediatags.Read(f.Path)
			file.Tags, file.DurationMs = facts.Tags, facts.DurationMs
		}
		files = append(files, file)
	}
	sets := r.newHashSets(assign, files)
	defer r.reportHashes(assign, result.InfoHash, files, sets)
	ticket, err := r.proveContent(ctx, assign, local, sets, files)
	if err != nil {
		return err
	}
	var entries []protocol.ManifestEntry
	for {
		entries, err = r.uploader.SubmitManifest(ctx, assign.ManifestURL, assign.UploadToken, ticket, files)
		var proof *uploader.ProofRequest
		if !errors.As(err, &proof) {
			if err != nil {
				return err
			}
			break
		}
		if err := proof.Answer(files, local); err != nil {
			return err
		}
	}

	var totalBytes, doneBytes int64
	for _, entry := range entries {
		totalBytes += entry.Upload.TotalBytes
	}
	for _, entry := range entries {
		path, ok := local[entry.SourcePath]
		if !ok {
			return fmt.Errorf("the instance archives %q, which the task did not download", entry.SourcePath)
		}
		r.logger.Info("uploading file",
			"downloadId", assign.DownloadID,
			"sourcePath", entry.SourcePath,
			"objectKey", entry.Upload.ObjectKey,
			"sizeBytes", entry.Upload.TotalBytes,
		)
		base := doneBytes
		held := entry.Upload.HeldBytes()
		res, err := r.uploader.Transfer(ctx, uploader.UploadRequest{
			UploadBaseURL: uploadBaseURL,
			UploadToken:   assign.UploadToken,
			FilePath:      path,
			Hashes:        sets.unread(entry.SourcePath),
			OnProgress: func(uploadedBytes, _, uploadBps int64) {
				usage.observeStorageFile(uploadedBytes - held)
				r.emitProgress(ctx, aria2.Progress{
					DownloadID:       assign.DownloadID,
					Stage:            protocol.DownloadProgressAirtroveStageUploading,
					CompletedLength:  result.TotalBytes,
					StorageUploaded:  base + uploadedBytes,
					TotalLength:      totalBytes,
					StorageUploadBps: uploadBps,
				})
			},
		}, &entry.Upload)
		if err != nil {
			return fmt.Errorf("%s: %w", entry.SourcePath, err)
		}
		doneBytes += entry.Upload.TotalBytes
		usage.finishStorageFile(entry.Upload.TotalBytes - held)
		if r.cfg.Lan != nil {
			objectKey := res.ObjectKey
			if objectKey == "" {
				objectKey = entry.Upload.ObjectKey
			}
			fileName := entry.Upload.FileName
			if fileName == "" {
				fileName = filepath.Base(path)
			}
			r.cfg.Lan.KeepArchived(path, entry.Upload.StorageID, objectKey, fileName, entry.Upload.TotalBytes)
		}
		r.logger.Info("archived file",
			"downloadId", assign.DownloadID,
			"uploadId", res.UploadID,
			"objectKey", res.ObjectKey,
			"instantUpload", res.Skipped,
		)
	}
	return nil
}

func (r *Runner) handleTaskError(downloadID string, state *activeTask, err error) bool {
	r.mu.Lock()
	canceled := state.canceled
	aborted := state.aborted
	paused := state.paused
	reason := state.reason
	detached := r.detached
	r.mu.Unlock()

	if paused && !aborted && !canceled && !detached {
		return true
	}
	if aborted || canceled {
		r.mu.Lock()
		state.outcome = &stoppedTask{status: aria2.StatusRemoved, message: reason}
		r.mu.Unlock()
	}
	if aborted {
		r.deliverAbort(downloadID, reason)
		return false
	}
	if canceled {
		r.emit(context.Background(), protocol.TaskControl{
			Type:       protocol.TypeTaskCancel,
			DownloadID: downloadID,
			Reason:     reason,
		})
		return false
	}
	if errors.Is(err, context.Canceled) {
		r.mu.Lock()
		state.kept = !detached
		r.mu.Unlock()
		return false
	}

	r.logger.Error("task failed", "downloadId", downloadID, "error", err)
	r.mu.Lock()
	state.outcome = &stoppedTask{status: aria2.StatusError, message: err.Error()}
	r.mu.Unlock()
	r.emit(context.Background(), protocol.TaskFailed{
		Type:       protocol.TypeTaskFailed,
		DownloadID: downloadID,
		Error:      err.Error(),
		Code:       failureCode(err),
	})
	return false
}

func (r *Runner) deliverAbort(downloadID, reason string) {
	r.mu.Lock()
	r.pendingAborts[downloadID] = protocol.TaskControl{
		Type:       protocol.TypeTaskAbort,
		DownloadID: downloadID,
		Reason:     reason,
	}
	r.mu.Unlock()
	r.flushPendingAborts(context.Background())
}

func (r *Runner) flushPendingAborts(ctx context.Context) {
	r.flushMu.Lock()
	defer r.flushMu.Unlock()
	for {
		sender, next, ok := r.nextPendingAbort()
		if !ok {
			return
		}
		if err := sender.SendJSON(ctx, next); err != nil {
			r.logger.Warn("failed to send task.abort; will retry on reconnect", "downloadId", next.DownloadID, "error", err)
			return
		}
		r.mu.Lock()
		delete(r.pendingAborts, next.DownloadID)
		r.mu.Unlock()
	}
}

func (r *Runner) nextPendingAbort() (Sender, protocol.TaskControl, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.sender == nil || r.detached {
		return nil, protocol.TaskControl{}, false
	}
	for _, msg := range r.pendingAborts {
		return r.sender, msg, true
	}
	return nil, protocol.TaskControl{}, false
}

// [spec: downloads/tasks/progress/quiet-progress]
func (r *Runner) emitProgress(ctx context.Context, msg aria2.Progress) {
	r.mu.Lock()
	last, sent := r.lastProgress[msg.DownloadID]
	r.mu.Unlock()
	if sent && last == msg {
		return
	}
	if !r.emit(ctx, r.progressFrame(msg)) {
		return
	}
	r.mu.Lock()
	if _, running := r.active[msg.DownloadID]; running {
		r.lastProgress[msg.DownloadID] = msg
	}
	r.mu.Unlock()
}

func (r *Runner) emit(ctx context.Context, msg any) bool {
	r.mu.Lock()
	sender := r.sender
	detached := r.detached
	r.mu.Unlock()
	if sender == nil || detached {
		return false
	}
	if err := sender.SendJSON(ctx, msg); err != nil {
		r.logger.Warn("failed to send hub event", "error", err)
		return false
	}
	return true
}
