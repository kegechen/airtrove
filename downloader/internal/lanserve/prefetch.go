package lanserve

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bonaysoft/airtrove/downloader/internal/aria2"
)

const (
	maxPrefetchQueue        = 500
	maxRecentFailures       = 20
	defaultIdleReadTimeout  = 60 * time.Second
	defaultMinDiskFreeBytes = int64(1024 * 1024 * 1024) // 1 GiB safety reserve
	maxPrefetchRetries      = 3
	maxPrefetchRedirects    = 5
	maxThrottleRequeues     = 4
	defaultThrottleBackoff  = 15 * time.Second
	maxThrottleBackoff      = 2 * time.Minute
)

var errIdleReadTimeout = errors.New("download stalled (idle read timeout)")

type throttleError struct {
	err error
}

func (e *throttleError) Error() string { return e.err.Error() }
func (e *throttleError) Unwrap() error { return e.err }

type SessionAuth struct {
	LinkURL  string
	SignPOST func(targetURL string) (http.Header, error)
}

type PrefetchItemInput struct {
	FileID    string `json:"fileId"`
	StorageID string `json:"storageId"`
	ObjectKey string `json:"objectKey"`
	FileName  string `json:"fileName"`
	SizeBytes int64  `json:"sizeBytes"`
	Grant     string `json:"grant"`
}

type PrefetchRequest struct {
	Items []PrefetchItemInput `json:"items"`
}

type PrefetchResponse struct {
	Queued             int `json:"queued"`
	SkippedCached      int `json:"skippedCached"`
	SkippedActive      int `json:"skippedActive"`
	SkippedTooLarge    int `json:"skippedTooLarge"`
	SkippedUnsupported int `json:"skippedUnsupported"`
}

type CancelRequest struct {
	FileID string `json:"fileId,omitempty"`
}

type CancelResponse struct {
	CanceledActive int `json:"canceledActive"`
	CanceledQueued int `json:"canceledQueued"`
}

type ActivePrefetchView struct {
	FileID          string `json:"fileId"`
	FileName        string `json:"fileName"`
	DownloadedBytes int64  `json:"downloadedBytes"`
	TotalBytes      int64  `json:"totalBytes"`
	SpeedBps        int64  `json:"speedBps"`
}

type QueuedPrefetchView struct {
	FileID     string `json:"fileId"`
	FileName   string `json:"fileName"`
	TotalBytes int64  `json:"totalBytes"`
}

type FailedPrefetchView struct {
	FileID   string `json:"fileId"`
	FileName string `json:"fileName"`
	Error    string `json:"error"`
	FailedAt int64  `json:"failedAt"`
}

type CacheStatusResponse struct {
	LanURL                string               `json:"lanUrl"`
	CacheUsedBytes        int64                `json:"cacheUsedBytes"`
	CacheMaxBytes         int64                `json:"cacheMaxBytes"`
	CachedCount           int                  `json:"cachedCount"`
	WatchCount            int                  `json:"watchCount"`
	PrefetchConcurrency   int                  `json:"prefetchConcurrency"`
	PerStorageConcurrency int                  `json:"perStorageConcurrency"`
	Active                []ActivePrefetchView `json:"active"`
	Queued                []QueuedPrefetchView `json:"queued"`
	RecentFailed          []FailedPrefetchView `json:"recentFailed"`
}

type prefetchLinkResponse struct {
	URL                  string            `json:"url"`
	Headers              map[string]string `json:"headers"`
	AllowedHeaderDomains []string          `json:"allowedHeaderDomains"`
	SizeBytes            int64             `json:"sizeBytes"`
}

type prefetchJob struct {
	Sub        string
	LocalID    string
	Ext        string
	FileID     string
	StorageID  string
	ObjectKey  string
	FileName   string
	SizeBytes  int64
	Grant      string
	Requeues   int
	RetryAfter time.Time
}

type activePrefetch struct {
	job             prefetchJob
	downloadedBytes int64
	totalBytes      int64
	speedBps        int64
	reservedBytes   int64
	canceled        bool
	cancel          context.CancelFunc
}

type prefetchManager struct {
	srv             *Server
	workers         int
	perStorageLimit int

	mu              sync.Mutex
	sessions        map[string]SessionAuth
	queued          []prefetchJob
	active          map[string]*activePrefetch // keyed by localID
	recentFailed    []FailedPrefetchView
	protectedIDs    map[string]struct{} // recently prefetched IDs protected from self-eviction in same wave
	notify          chan struct{}
	linkClient      *http.Client
	cdnClient       *http.Client
	idleTimeout     time.Duration
	throttleBackoff time.Duration
	minDiskFree     int64
	allowLoopback   bool // test-only override for httptest.Server
	wg              sync.WaitGroup
}

func newPrefetchManager(srv *Server) *prefetchManager {
	workers := srv.cfg.PrefetchConcurrency
	if workers <= 0 {
		workers = DefaultPrefetchConcurrency
	} else if workers > MaxPrefetchConcurrency {
		workers = MaxPrefetchConcurrency
	}
	perStorage := srv.cfg.PrefetchPerStorageConcurrency
	if perStorage <= 0 {
		perStorage = DefaultPrefetchPerStorageLimit
	} else if perStorage > MaxPrefetchConcurrency {
		perStorage = MaxPrefetchConcurrency
	}
	pm := &prefetchManager{
		srv:             srv,
		workers:         workers,
		perStorageLimit: perStorage,
		sessions:        make(map[string]SessionAuth),
		active:          make(map[string]*activePrefetch),
		protectedIDs:    make(map[string]struct{}),
		notify:          make(chan struct{}, workers),
		linkClient:      &http.Client{Timeout: 20 * time.Second},
		idleTimeout:     defaultIdleReadTimeout,
		throttleBackoff: defaultThrottleBackoff,
		minDiskFree:     defaultMinDiskFreeBytes,
	}
	pm.cdnClient = pm.buildCDNClient()
	return pm
}

func (pm *prefetchManager) buildCDNClient() *http.Client {
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		Proxy:                 nil, // Direct broadband download, bypassing system proxy.
		ResponseHeaderTimeout: 30 * time.Second,
		IdleConnTimeout:       60 * time.Second,
		MaxIdleConns:          max(pm.workers*2, 16),
		MaxIdleConnsPerHost:   max(pm.workers, 4),
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			if pm.allowLoopback {
				return dialer.DialContext(ctx, network, addr)
			}
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
			if err != nil {
				return nil, err
			}
			var allowed []netip.Addr
			for _, ip := range ips {
				unmapped := ip.Unmap()
				if isAllowedPublicIP(unmapped) {
					allowed = append(allowed, unmapped)
				}
			}
			if len(allowed) == 0 {
				return nil, errors.New("download host resolved to non-public IP address")
			}
			var lastErr error
			for _, ip := range allowed {
				conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(ip.String(), port))
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			return nil, lastErr
		},
	}
	return &http.Client{
		Transport: transport,
		Timeout:   0, // Managed via per-Read idle timeout to support multi-GB files.
	}
}

func (s *Server) RegisterSession(sub string, auth SessionAuth) {
	s.RegisterSub(sub)
	sub = strings.TrimSpace(sub)
	if sub == "" || strings.TrimSpace(auth.LinkURL) == "" || auth.SignPOST == nil {
		return
	}
	s.prefetch.mu.Lock()
	s.prefetch.sessions[sub] = auth
	s.prefetch.mu.Unlock()
}

func (s *Server) UnregisterSession(sub string) {
	sub = strings.TrimSpace(sub)
	if sub == "" {
		return
	}
	pm := s.prefetch
	pm.mu.Lock()
	delete(pm.sessions, sub)
	kept := pm.queued[:0]
	for _, job := range pm.queued {
		if job.Sub != sub {
			kept = append(kept, job)
		}
	}
	pm.queued = kept
	var cancels []context.CancelFunc
	for _, act := range pm.active {
		if act.job.Sub == sub {
			act.canceled = true
			if act.cancel != nil {
				cancels = append(cancels, act.cancel)
			}
		}
	}
	pm.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (s *Server) EnqueuePrefetch(sub string, req PrefetchRequest) PrefetchResponse {
	var resp PrefetchResponse
	if s.cacheRoot == "" {
		resp.SkippedUnsupported = len(req.Items)
		return resp
	}
	pm := s.prefetch
	pm.mu.Lock()
	defer pm.mu.Unlock()

	if len(pm.active) == 0 && len(pm.queued) == 0 {
		clear(pm.protectedIDs)
	}

	queuedIDs := make(map[string]bool, len(pm.queued))
	for _, q := range pm.queued {
		queuedIDs[q.LocalID] = true
	}
	clearFailed := make(map[string]bool)

	for _, item := range req.Items {
		ext := strings.ToLower(filepath.Ext(strings.TrimSpace(item.FileName)))
		if _, ok := allowedMediaExts[ext]; !ok {
			resp.SkippedUnsupported++
			continue
		}
		if s.cfg.CacheMaxBytes > 0 && item.SizeBytes > s.cfg.CacheMaxBytes {
			resp.SkippedTooLarge++
			continue
		}
		localID := makeLocalID("cache", item.StorageID+"\x00"+normalizeObjectKey(item.ObjectKey))
		if s.hasValidCachedEntry(localID) {
			resp.SkippedCached++
			if item.FileID != "" {
				clearFailed[item.FileID] = true
			}
			continue
		}
		if pm.active[localID] != nil || queuedIDs[localID] {
			resp.SkippedActive++
			if item.FileID != "" {
				clearFailed[item.FileID] = true
			}
			continue
		}
		if len(pm.queued) >= maxPrefetchQueue {
			break
		}
		pm.queued = append(pm.queued, prefetchJob{
			Sub:       sub,
			LocalID:   localID,
			Ext:       ext,
			FileID:    item.FileID,
			StorageID: item.StorageID,
			ObjectKey: item.ObjectKey,
			FileName:  item.FileName,
			SizeBytes: item.SizeBytes,
			Grant:     item.Grant,
		})
		queuedIDs[localID] = true
		if item.FileID != "" {
			clearFailed[item.FileID] = true
		}
		resp.Queued++
	}
	if len(clearFailed) > 0 && len(pm.recentFailed) > 0 {
		kept := pm.recentFailed[:0]
		for _, fail := range pm.recentFailed {
			if !clearFailed[fail.FileID] {
				kept = append(kept, fail)
			}
		}
		pm.recentFailed = kept
	}
	if resp.Queued > 0 {
		pm.signalNLocked(resp.Queued)
	}
	return resp
}

func (s *Server) CancelPrefetch(req CancelRequest) CancelResponse {
	targetFileID := strings.TrimSpace(req.FileID)
	pm := s.prefetch
	pm.mu.Lock()
	var resp CancelResponse
	kept := pm.queued[:0]
	for _, job := range pm.queued {
		if targetFileID == "" || job.FileID == targetFileID {
			resp.CanceledQueued++
			continue
		}
		kept = append(kept, job)
	}
	pm.queued = kept

	var cancels []context.CancelFunc
	for _, act := range pm.active {
		if targetFileID == "" || act.job.FileID == targetFileID {
			resp.CanceledActive++
			act.canceled = true
			if act.cancel != nil {
				cancels = append(cancels, act.cancel)
			}
		}
	}
	pm.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
	return resp
}

func (s *Server) CacheStatus() CacheStatusResponse {
	var used int64
	var cachedCount, watchCount int
	s.mu.RLock()
	for _, entry := range s.entries {
		if entry.Source == "cache" {
			used += entry.SizeBytes
			cachedCount++
		} else if entry.Source == "watch" {
			watchCount++
		}
	}
	s.mu.RUnlock()

	pm := s.prefetch
	pm.mu.Lock()
	active := make([]ActivePrefetchView, 0, len(pm.active))
	for _, act := range pm.active {
		active = append(active, ActivePrefetchView{
			FileID:          act.job.FileID,
			FileName:        act.job.FileName,
			DownloadedBytes: act.downloadedBytes,
			TotalBytes:      act.totalBytes,
			SpeedBps:        act.speedBps,
		})
	}
	queued := make([]QueuedPrefetchView, 0, len(pm.queued))
	for _, q := range pm.queued {
		queued = append(queued, QueuedPrefetchView{
			FileID:     q.FileID,
			FileName:   q.FileName,
			TotalBytes: q.SizeBytes,
		})
	}
	failed := make([]FailedPrefetchView, len(pm.recentFailed))
	copy(failed, pm.recentFailed)
	pm.mu.Unlock()

	sort.Slice(active, func(i, j int) bool {
		if active[i].FileName != active[j].FileName {
			return active[i].FileName < active[j].FileName
		}
		return active[i].FileID < active[j].FileID
	})

	return CacheStatusResponse{
		LanURL:                s.lanBaseURL,
		CacheUsedBytes:        used,
		CacheMaxBytes:         s.cfg.CacheMaxBytes,
		CachedCount:           cachedCount,
		WatchCount:            watchCount,
		PrefetchConcurrency:   pm.workers,
		PerStorageConcurrency: pm.perStorageLimit,
		Active:                active,
		Queued:                queued,
		RecentFailed:          failed,
	}
}

func (pm *prefetchManager) signalLocked() {
	select {
	case pm.notify <- struct{}{}:
	default:
	}
}

func (pm *prefetchManager) signalNLocked(n int) {
	limit := min(n, pm.workers)
	for i := 0; i < limit; i++ {
		select {
		case pm.notify <- struct{}{}:
		default:
			return
		}
	}
}

func (pm *prefetchManager) startWorkers(ctx context.Context) {
	for i := 0; i < pm.workers; i++ {
		pm.wg.Add(1)
		go func() {
			defer pm.wg.Done()
			pm.workerLoop(ctx)
		}()
	}
}

func (pm *prefetchManager) waitWorkers() {
	pm.wg.Wait()
	pm.cdnClient.CloseIdleConnections()
	pm.srv.cleanPrefetchTemps()
}

func (pm *prefetchManager) workerLoop(ctx context.Context) {
	for {
		jobCtx, job, act, waitUntil, ok := pm.popNext(ctx)
		if !ok {
			if ctx.Err() != nil {
				return
			}
			if !waitUntil.IsZero() {
				wait := time.Until(waitUntil)
				if wait <= 0 {
					continue
				}
				timer := time.NewTimer(wait)
				select {
				case <-ctx.Done():
					timer.Stop()
					return
				case <-pm.notify:
					timer.Stop()
					continue
				case <-timer.C:
					continue
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-pm.notify:
				continue
			}
		}
		pm.runJob(jobCtx, job, act)
	}
}

func (pm *prefetchManager) popNext(parent context.Context) (context.Context, prefetchJob, *activePrefetch, time.Time, bool) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	if parent.Err() != nil || len(pm.queued) == 0 {
		return nil, prefetchJob{}, nil, time.Time{}, false
	}
	activeByStorage := make(map[string]int, len(pm.active))
	for _, act := range pm.active {
		activeByStorage[act.job.StorageID]++
	}

	now := time.Now()
	pickIdx := -1
	var earliestDelay time.Time
	for i, candidate := range pm.queued {
		if pm.perStorageLimit > 0 && candidate.StorageID != "" && activeByStorage[candidate.StorageID] >= pm.perStorageLimit {
			continue
		}
		if !candidate.RetryAfter.IsZero() && candidate.RetryAfter.After(now) {
			if earliestDelay.IsZero() || candidate.RetryAfter.Before(earliestDelay) {
				earliestDelay = candidate.RetryAfter
			}
			continue
		}
		pickIdx = i
		break
	}
	if pickIdx < 0 {
		return nil, prefetchJob{}, nil, earliestDelay, false
	}

	job := pm.queued[pickIdx]
	pm.queued = append(pm.queued[:pickIdx], pm.queued[pickIdx+1:]...)
	jobCtx, cancel := context.WithCancel(parent)
	act := &activePrefetch{
		job:           job,
		totalBytes:    job.SizeBytes,
		reservedBytes: max(job.SizeBytes, 0),
		cancel:        cancel,
	}
	pm.active[job.LocalID] = act
	if len(pm.queued) > 0 {
		pm.signalLocked()
	}
	return jobCtx, job, act, time.Time{}, true
}

func (pm *prefetchManager) runJob(jobCtx context.Context, job prefetchJob, act *activePrefetch) {
	pm.mu.Lock()
	auth, hasAuth := pm.sessions[job.Sub]
	cancel := act.cancel
	pm.mu.Unlock()
	var requeueJob *prefetchJob
	var requeueErrMsg string
	defer func() {
		pm.mu.Lock()
		delete(pm.active, job.LocalID)
		if requeueJob != nil && !act.canceled && jobCtx.Err() == nil {
			if _, ok := pm.sessions[requeueJob.Sub]; ok {
				if len(pm.queued) < maxPrefetchQueue {
					pm.queued = append(pm.queued, *requeueJob)
				} else {
					pm.recordFailureLocked(job, requeueErrMsg)
				}
			}
		}
		if len(pm.queued) > 0 {
			pm.signalLocked()
		}
		if len(pm.active) == 0 && len(pm.queued) == 0 {
			clear(pm.protectedIDs)
		}
		pm.mu.Unlock()
		if cancel != nil {
			cancel()
		}
	}()

	if jobCtx.Err() != nil {
		return
	}
	if !hasAuth {
		pm.recordFailure(job, "session disconnected")
		return
	}
	if pm.srv.hasValidCachedEntry(job.LocalID) {
		return
	}
	if err := pm.checkCapacityBeforeDownload(job); err != nil {
		pm.recordFailure(job, err.Error())
		return
	}

	tmpFile, err := os.CreateTemp(pm.srv.cacheRoot, job.LocalID+".*.prefetch.tmp")
	if err != nil {
		pm.recordFailure(job, "cannot create temp cache file")
		return
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Close()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	written, expectedSize, err := pm.downloadWithResume(jobCtx, auth, job, act, tmpPath)
	if err != nil {
		if jobCtx.Err() != nil {
			return
		}
		var thErr *throttleError
		if errors.As(err, &thErr) && job.Requeues < maxThrottleRequeues {
			delay := pm.throttleBackoff << job.Requeues
			if delay > maxThrottleBackoff {
				delay = maxThrottleBackoff
			}
			nextJob := job
			nextJob.Requeues++
			nextJob.RetryAfter = time.Now().Add(delay)
			requeueJob = &nextJob
			requeueErrMsg = sanitizeError(err)
			pm.srv.logger.Info("LAN prefetch throttled; re-queuing with backoff",
				"fileId", job.FileID,
				"fileName", job.FileName,
				"requeue", nextJob.Requeues,
				"backoff", delay,
				"error", requeueErrMsg,
			)
			return
		}
		pm.recordFailure(job, sanitizeError(err))
		return
	}
	if written <= 0 || (expectedSize > 0 && written != expectedSize) {
		pm.recordFailure(job, fmt.Sprintf("incomplete download: got %d bytes, expected %d", written, expectedSize))
		return
	}

	dstPath := filepath.Join(pm.srv.cacheRoot, job.LocalID+job.Ext)
	committed, err := pm.commitFile(job, tmpPath, dstPath, written)
	if err != nil {
		pm.recordFailure(job, sanitizeError(err))
		return
	}
	if committed {
		cleanupTmp = false
		pm.mu.Lock()
		pm.protectedIDs[job.LocalID] = struct{}{}
		pm.mu.Unlock()
	}
}

func (pm *prefetchManager) checkCapacityBeforeDownload(job prefetchJob) error {
	needed := max(job.SizeBytes, 0)
	if pm.minDiskFree > 0 {
		if disk, err := aria2.DiskOf(pm.srv.cacheRoot); err == nil {
			if disk.Free < needed+pm.minDiskFree {
				return errors.New("insufficient free disk space on cache volume")
			}
		}
	}
	maxBytes := pm.srv.cfg.CacheMaxBytes
	if maxBytes <= 0 || needed == 0 {
		return nil
	}
	pm.mu.Lock()
	var reserved int64
	for id, act := range pm.active {
		if id != job.LocalID {
			reserved += act.reservedBytes
		}
	}
	protectedCopy := make(map[string]struct{}, len(pm.protectedIDs))
	for id := range pm.protectedIDs {
		protectedCopy[id] = struct{}{}
	}
	pm.mu.Unlock()

	var protectedBytes int64
	pm.srv.mu.RLock()
	for id, entry := range pm.srv.entries {
		if entry.Source != "cache" {
			continue
		}
		if pm.srv.activeStreams[id] > 0 {
			protectedBytes += entry.SizeBytes
			continue
		}
		if _, ok := protectedCopy[id]; ok {
			protectedBytes += entry.SizeBytes
		}
	}
	pm.srv.mu.RUnlock()

	if protectedBytes+reserved+needed > maxBytes {
		return errors.New("quota_exhausted: LAN cache limit reached by active/protected items")
	}
	return nil
}

func (pm *prefetchManager) fetchFreshLink(ctx context.Context, auth SessionAuth, fileID, grant string) (*prefetchLinkResponse, error) {
	payload, err := json.Marshal(struct {
		FileID string `json:"fileId"`
		Grant  string `json:"grant"`
	}{FileID: fileID, Grant: grant})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, auth.LinkURL, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	signed, err := auth.SignPOST(auth.LinkURL)
	if err != nil {
		return nil, fmt.Errorf("sign DPoP: %w", err)
	}
	for k, vals := range signed {
		for _, v := range vals {
			req.Header.Add(k, v)
		}
	}
	resp, err := pm.linkClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("request prefetch link: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		err := fmt.Errorf("prefetch link refused (HTTP %d)", resp.StatusCode)
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
			return nil, &throttleError{err: err}
		}
		return nil, err
	}
	var out prefetchLinkResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 32*1024)).Decode(&out); err != nil {
		return nil, fmt.Errorf("decode prefetch link: %w", err)
	}
	parsed, err := url.Parse(strings.TrimSpace(out.URL))
	if err != nil || parsed.Host == "" || parsed.User != nil {
		return nil, errors.New("invalid download URL returned by server")
	}
	if !pm.allowLoopback && parsed.Scheme != "https" {
		return nil, errors.New("download URL must use https")
	}
	return &out, nil
}

func (pm *prefetchManager) downloadWithResume(
	ctx context.Context,
	auth SessionAuth,
	job prefetchJob,
	act *activePrefetch,
	tmpPath string,
) (int64, int64, error) {
	var offset int64
	expectedSize := job.SizeBytes
	var lastErr error

	for attempt := 0; attempt < maxPrefetchRetries; attempt++ {
		if ctx.Err() != nil {
			return 0, expectedSize, ctx.Err()
		}
		link, err := pm.fetchFreshLink(ctx, auth, job.FileID, job.Grant)
		if err != nil {
			return 0, expectedSize, err
		}
		if link.SizeBytes > 0 {
			expectedSize = link.SizeBytes
			if pm.srv.cfg.CacheMaxBytes > 0 && expectedSize > pm.srv.cfg.CacheMaxBytes {
				return 0, expectedSize, errors.New("file size exceeds LAN cache limit")
			}
			pm.mu.Lock()
			act.totalBytes = expectedSize
			act.reservedBytes = expectedSize
			pm.mu.Unlock()
		}

		n, total, retryable, err := pm.downloadAttempt(ctx, link, offset, expectedSize, act, tmpPath)
		if total > 0 && expectedSize <= 0 {
			expectedSize = total
			pm.mu.Lock()
			act.totalBytes = expectedSize
			pm.mu.Unlock()
		}
		offset = n
		if err == nil {
			return offset, expectedSize, nil
		}
		lastErr = err
		if !retryable || ctx.Err() != nil {
			return offset, expectedSize, err
		}
	}
	return offset, expectedSize, lastErr
}

func (pm *prefetchManager) downloadAttempt(
	parent context.Context,
	link *prefetchLinkResponse,
	offset int64,
	expectedSize int64,
	act *activePrefetch,
	tmpPath string,
) (int64, int64, bool, error) {
	reqCtx, reqCancel := context.WithCancelCause(parent)
	defer reqCancel(nil)

	initialURL, err := url.Parse(link.URL)
	if err != nil {
		return offset, expectedSize, false, errors.New("invalid download URL")
	}
	initialHost := strings.ToLower(initialURL.Hostname())

	client := &http.Client{
		Transport: pm.cdnClient.Transport,
		Timeout:   0,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxPrefetchRedirects {
				return errors.New("too many redirects")
			}
			if req.URL.User != nil {
				return errors.New("refusing redirect with userinfo")
			}
			if !pm.allowLoopback && req.URL.Scheme != "https" {
				return errors.New("refusing non-https redirect")
			}
			nextHost := strings.ToLower(req.URL.Hostname())
			if hostMatchesAllowed(nextHost, initialHost, link.AllowedHeaderDomains) {
				for k, v := range link.Headers {
					req.Header.Set(k, v)
				}
			} else {
				for k := range link.Headers {
					if !strings.EqualFold(k, "User-Agent") {
						req.Header.Del(k)
					}
				}
				req.Header.Del("Cookie")
				req.Header.Del("Authorization")
				req.Header.Del("Referer")
			}
			if offset > 0 {
				req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
			}
			return nil
		},
	}

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, link.URL, nil)
	if err != nil {
		return offset, expectedSize, false, err
	}
	for k, v := range link.Headers {
		req.Header.Set(k, v)
	}
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}

	resp, err := client.Do(req)
	if err != nil {
		return offset, expectedSize, true, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		err := fmt.Errorf("upstream drive refused download (HTTP %d); refresh drive authorization", resp.StatusCode)
		if resp.StatusCode == http.StatusForbidden && offset == 0 {
			return offset, expectedSize, false, &throttleError{err: err}
		}
		return offset, expectedSize, false, err
	}
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		_ = os.Truncate(tmpPath, 0)
		return 0, expectedSize, true, errors.New("range not satisfiable; restarting from byte 0")
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		err := fmt.Errorf("upstream HTTP %d", resp.StatusCode)
		if resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests {
			if offset == 0 {
				return offset, expectedSize, false, &throttleError{err: err}
			}
			return offset, expectedSize, true, err
		}
		return offset, expectedSize, false, err
	}

	var declaredTotal int64
	openFlags := os.O_WRONLY
	if resp.StatusCode == http.StatusPartialContent {
		start, total, ok := parseContentRange(resp.Header.Get("Content-Range"))
		if !ok || start != offset {
			_ = os.Truncate(tmpPath, 0)
			return 0, expectedSize, true, errors.New("unexpected Content-Range; restarting from byte 0")
		}
		declaredTotal = total
		openFlags |= os.O_APPEND
	} else {
		if offset > 0 {
			offset = 0
		}
		openFlags |= os.O_TRUNC
		if resp.ContentLength > 0 {
			declaredTotal = resp.ContentLength
		}
	}
	if declaredTotal > 0 && expectedSize <= 0 {
		expectedSize = declaredTotal
	}
	maxBytes := pm.srv.cfg.CacheMaxBytes
	if maxBytes > 0 && ((expectedSize > 0 && expectedSize > maxBytes) || (declaredTotal > 0 && declaredTotal > maxBytes)) {
		return offset, expectedSize, false, errors.New("file size exceeds LAN cache limit")
	}

	out, err := os.OpenFile(tmpPath, openFlags, 0o644)
	if err != nil {
		return offset, expectedSize, false, err
	}
	defer out.Close()

	buf := make([]byte, 256*1024)
	lastTick := time.Now()
	var tickBytes int64

	for {
		idle := time.AfterFunc(pm.idleTimeout, func() { reqCancel(errIdleReadTimeout) })
		n, readErr := resp.Body.Read(buf)
		idle.Stop()

		if n > 0 {
			nextOffset := offset + int64(n)
			if maxBytes > 0 && nextOffset > maxBytes {
				return offset, expectedSize, false, errors.New("download exceeded LAN cache limit")
			}
			if expectedSize > 0 && nextOffset > expectedSize {
				return offset, expectedSize, false, errors.New("download exceeded declared file size")
			}
			if _, wErr := out.Write(buf[:n]); wErr != nil {
				return offset, expectedSize, false, fmt.Errorf("write cache file: %w", wErr)
			}
			offset = nextOffset
			tickBytes += int64(n)
			now := time.Now()
			if dt := now.Sub(lastTick); dt >= 500*time.Millisecond {
				bps := int64(float64(tickBytes) / dt.Seconds())
				pm.mu.Lock()
				act.downloadedBytes = offset
				act.speedBps = bps
				pm.mu.Unlock()
				lastTick = now
				tickBytes = 0
			}
		}
		if readErr == io.EOF {
			pm.mu.Lock()
			act.downloadedBytes = offset
			act.speedBps = 0
			pm.mu.Unlock()
			return offset, expectedSize, false, nil
		}
		if readErr != nil {
			if errors.Is(context.Cause(reqCtx), errIdleReadTimeout) {
				return offset, expectedSize, true, errIdleReadTimeout
			}
			return offset, expectedSize, true, readErr
		}
	}
}

func (pm *prefetchManager) commitFile(job prefetchJob, tmpPath, dstPath string, sizeBytes int64) (bool, error) {
	pm.mu.Lock()
	protectedSnapshot := make(map[string]struct{}, len(pm.protectedIDs))
	for id := range pm.protectedIDs {
		protectedSnapshot[id] = struct{}{}
	}
	pm.mu.Unlock()

	s := pm.srv
	s.mu.Lock()
	if s.activeStreams[job.LocalID] > 0 || s.entries[job.LocalID] != nil {
		s.mu.Unlock()
		return false, nil
	}
	if err := os.Rename(tmpPath, dstPath); err != nil {
		s.mu.Unlock()
		return false, fmt.Errorf("commit cached file: %w", err)
	}
	info, err := os.Stat(dstPath)
	if err != nil {
		_ = os.Remove(dstPath)
		s.mu.Unlock()
		return false, err
	}
	now := time.Now().Unix()
	s.entries[job.LocalID] = &Entry{
		LocalID:      job.LocalID,
		Path:         dstPath,
		RootDir:      s.cacheRoot,
		StorageID:    job.StorageID,
		ObjectKey:    normalizeObjectKey(job.ObjectKey),
		FileName:     job.FileName,
		SizeBytes:    sizeBytes,
		ModTimeUnix:  info.ModTime().Unix(),
		LastAccessAt: now,
		Source:       "cache",
	}
	s.evictLockedWithProtected(job.LocalID, protectedSnapshot)
	s.saveCacheIndexLocked()
	s.mu.Unlock()
	s.logger.Info("prefetched cloud file into LAN cache", "localId", job.LocalID, "fileName", job.FileName, "sizeBytes", sizeBytes)
	return true, nil
}

func (pm *prefetchManager) recordFailure(job prefetchJob, msg string) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	pm.recordFailureLocked(job, msg)
}

func (pm *prefetchManager) recordFailureLocked(job prefetchJob, msg string) {
	pm.recentFailed = append([]FailedPrefetchView{{
		FileID:   job.FileID,
		FileName: job.FileName,
		Error:    msg,
		FailedAt: time.Now().Unix(),
	}}, pm.recentFailed...)
	if len(pm.recentFailed) > maxRecentFailures {
		pm.recentFailed = pm.recentFailed[:maxRecentFailures]
	}
	pm.srv.logger.Warn("LAN prefetch failed", "fileId", job.FileID, "fileName", job.FileName, "error", msg)
}

func (s *Server) hasValidCachedEntry(localID string) bool {
	s.mu.RLock()
	entry := s.entries[localID]
	s.mu.RUnlock()
	if entry == nil || entry.Source != "cache" {
		return false
	}
	_, info, err := safeOpenCheck(entry.RootDir, entry.Path)
	return err == nil && !info.IsDir()
}

func (s *Server) cleanPrefetchTemps() {
	if s.cacheRoot == "" {
		return
	}
	entries, err := os.ReadDir(s.cacheRoot)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		if strings.HasSuffix(entry.Name(), ".prefetch.tmp") {
			_ = os.Remove(filepath.Join(s.cacheRoot, entry.Name()))
		}
	}
}

func (s *Server) cleanOrphanTemps() {
	if s.cacheRoot == "" {
		return
	}
	entries, err := os.ReadDir(s.cacheRoot)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasSuffix(name, ".prefetch.tmp") || strings.HasSuffix(name, ".lnk") {
			_ = os.Remove(filepath.Join(s.cacheRoot, name))
		}
	}
}

func hostMatchesAllowed(host, initialHost string, allowedDomains []string) bool {
	if host == "" {
		return false
	}
	if host == initialHost {
		return true
	}
	for _, d := range allowedDomains {
		domain := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(d), "."))
		if domain != "" && (host == domain || strings.HasSuffix(host, "."+domain)) {
			return true
		}
	}
	return false
}

func parseContentRange(header string) (start, total int64, ok bool) {
	rest, found := strings.CutPrefix(strings.TrimSpace(header), "bytes ")
	if !found {
		return 0, 0, false
	}
	rangePart, totalPart, found := strings.Cut(rest, "/")
	if !found {
		return 0, 0, false
	}
	startStr, _, found := strings.Cut(rangePart, "-")
	if !found {
		return 0, 0, false
	}
	s, err := strconv.ParseInt(startStr, 10, 64)
	if err != nil || s < 0 {
		return 0, 0, false
	}
	if totalPart == "*" {
		return s, 0, true
	}
	t, err := strconv.ParseInt(totalPart, 10, 64)
	if err != nil || t <= 0 {
		return 0, 0, false
	}
	return s, t, true
}

var blockedPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),   // CGNAT / Tailscale
	netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments
	netip.MustParsePrefix("192.0.2.0/24"),    // TEST-NET-1
	netip.MustParsePrefix("198.18.0.0/15"),   // Benchmark
	netip.MustParsePrefix("198.51.100.0/24"), // TEST-NET-2
	netip.MustParsePrefix("203.0.113.0/24"),  // TEST-NET-3
	netip.MustParsePrefix("240.0.0.0/4"),     // Reserved
	netip.MustParsePrefix("2001:db8::/32"),   // Documentation IPv6
}

func isAllowedPublicIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsValid() || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() ||
		ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return false
	}
	for _, prefix := range blockedPublicPrefixes {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

func sanitizeError(err error) string {
	if err == nil {
		return ""
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		if parsed, parseErr := url.Parse(urlErr.URL); parseErr == nil {
			parsed.RawQuery = ""
			parsed.Fragment = ""
			parsed.User = nil
			return fmt.Sprintf("%s %s: %v", urlErr.Op, parsed.String(), urlErr.Err)
		}
		return fmt.Sprintf("%s: %v", urlErr.Op, urlErr.Err)
	}
	return err.Error()
}

func DeriveLanLinkURL(sessionURL, downloaderID string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(sessionURL))
	if err != nil || parsed.Host == "" {
		return "", fmt.Errorf("invalid session URL %q", sessionURL)
	}
	switch strings.ToLower(parsed.Scheme) {
	case "wss", "https":
		parsed.Scheme = "https"
	case "ws", "http":
		parsed.Scheme = "http"
	default:
		return "", fmt.Errorf("unsupported session URL scheme %q", parsed.Scheme)
	}
	parsed.Path = "/api/downloaders/" + url.PathEscape(downloaderID) + "/lan-cache/link"
	parsed.RawQuery = ""
	parsed.Fragment = ""
	return parsed.String(), nil
}
