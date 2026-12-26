package lanserve

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	CapabilityName                 = "lan_serve"
	DefaultListenAddr              = ":18920"
	DefaultCacheMaxBytes           = int64(200) * 1024 * 1024 * 1024
	DefaultPrefetchConcurrency     = 2
	DefaultPrefetchPerStorageLimit = 4
	MaxPrefetchConcurrency         = 16
	streamTokenTTL                 = 6 * time.Hour
	attestInterval                 = 5 * time.Minute
	attestTimeout                  = 5 * time.Second
	watchScanInterval              = 5 * time.Minute
	minFuzzyMatchBytes             = int64(1024 * 1024)
	indexFileName                  = "lan-index.json"
)

var allowedMediaExts = map[string]string{
	".mp4":  "video/mp4",
	".m4v":  "video/mp4",
	".mkv":  "video/x-matroska",
	".webm": "video/webm",
	".mov":  "video/quicktime",
	".ts":   "video/mp2t",
	".m2ts": "video/mp2t",
	".avi":  "video/x-msvideo",
	".flv":  "video/x-flv",
	".mp3":  "audio/mpeg",
	".flac": "audio/flac",
	".m4a":  "audio/mp4",
	".aac":  "audio/aac",
	".ogg":  "audio/ogg",
	".opus": "audio/opus",
	".wav":  "audio/wav",
}

type Config struct {
	ListenAddr                    string
	LanURL                        string
	CacheDir                      string
	CacheMaxBytes                 int64
	PrefetchConcurrency           int
	PrefetchPerStorageConcurrency int
	WatchDirs                     []string
	IPAttestURL                   string
	Logger                        *slog.Logger
}

type IPAttestation struct {
	Sub     string `json:"sub"`
	IP      string `json:"ip"`
	Country string `json:"country"`
	TS      int64  `json:"ts"`
	Sig     string `json:"sig"`
}

type ResolveRequest struct {
	StorageID  string `json:"storageId"`
	RemoteID   string `json:"remoteId"`
	RemotePath string `json:"remotePath"`
	FileName   string `json:"fileName"`
	SizeBytes  int64  `json:"sizeBytes"`
}

type ResolveResponse struct {
	URL        string         `json:"url,omitempty"`
	IPv4Attest *IPAttestation `json:"ipv4Attest,omitempty"`
	IPv6Attest *IPAttestation `json:"ipv6Attest,omitempty"`
}

type Entry struct {
	LocalID      string `json:"localId"`
	Path         string `json:"path"`
	RootDir      string `json:"rootDir"`
	StorageID    string `json:"storageId,omitempty"`
	ObjectKey    string `json:"objectKey,omitempty"`
	FileName     string `json:"fileName"`
	SizeBytes    int64  `json:"sizeBytes"`
	ModTimeUnix  int64  `json:"modTimeUnix"`
	LastAccessAt int64  `json:"lastAccessAt"`
	Source       string `json:"source"` // "cache" or "watch"
}

type attestCache struct {
	ipv4      *IPAttestation
	ipv6      *IPAttestation
	updatedAt time.Time
}

type Server struct {
	cfg        Config
	logger     *slog.Logger
	lanBaseURL string
	signingKey []byte
	cacheRoot  string
	watchRoots []string

	mu            sync.RWMutex
	ln            net.Listener
	entries       map[string]*Entry
	activeStreams map[string]int
	attestBySub   map[string]*attestCache
	attestAttempt map[string]time.Time
	subSet        map[string]struct{}
	prefetch      *prefetchManager
}

func New(cfg Config) (*Server, error) {
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if strings.TrimSpace(cfg.ListenAddr) == "" {
		cfg.ListenAddr = DefaultListenAddr
	}
	if cfg.CacheMaxBytes < 0 {
		cfg.CacheMaxBytes = 0
	}
	if cfg.PrefetchConcurrency <= 0 {
		cfg.PrefetchConcurrency = DefaultPrefetchConcurrency
	} else if cfg.PrefetchConcurrency > MaxPrefetchConcurrency {
		cfg.PrefetchConcurrency = MaxPrefetchConcurrency
	}
	if cfg.PrefetchPerStorageConcurrency <= 0 {
		cfg.PrefetchPerStorageConcurrency = DefaultPrefetchPerStorageLimit
	} else if cfg.PrefetchPerStorageConcurrency > MaxPrefetchConcurrency {
		cfg.PrefetchPerStorageConcurrency = MaxPrefetchConcurrency
	}

	lanBaseURL, err := resolveLanBaseURL(cfg.LanURL, cfg.ListenAddr)
	if err != nil {
		return nil, err
	}

	var cacheRoot string
	if strings.TrimSpace(cfg.CacheDir) != "" {
		abs, err := filepath.Abs(cfg.CacheDir)
		if err != nil {
			return nil, fmt.Errorf("resolve lan cache dir: %w", err)
		}
		if err := os.MkdirAll(abs, 0o755); err != nil {
			return nil, fmt.Errorf("create lan cache dir: %w", err)
		}
		if resolved, err := filepath.EvalSymlinks(abs); err == nil {
			abs = resolved
		}
		cacheRoot = abs
	}

	var watchRoots []string
	for _, dir := range cfg.WatchDirs {
		trimmed := strings.TrimSpace(dir)
		if trimmed == "" {
			continue
		}
		abs, err := filepath.Abs(trimmed)
		if err != nil {
			continue
		}
		if resolved, err := filepath.EvalSymlinks(abs); err == nil {
			abs = resolved
		}
		if info, err := os.Stat(abs); err == nil && info.IsDir() {
			watchRoots = append(watchRoots, abs)
		} else {
			cfg.Logger.Warn("ignoring unavailable LAN watch dir", "dir", trimmed)
		}
	}

	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return nil, fmt.Errorf("generate lan signing key: %w", err)
	}

	s := &Server{
		cfg:           cfg,
		logger:        cfg.Logger,
		lanBaseURL:    lanBaseURL,
		signingKey:    key,
		cacheRoot:     cacheRoot,
		watchRoots:    watchRoots,
		entries:       make(map[string]*Entry),
		activeStreams: make(map[string]int),
		attestBySub:   make(map[string]*attestCache),
		attestAttempt: make(map[string]time.Time),
		subSet:        make(map[string]struct{}),
	}
	s.prefetch = newPrefetchManager(s)
	s.cleanOrphanTemps()
	s.loadCacheIndex()
	s.ScanWatchDirs()
	return s, nil
}

func (s *Server) BaseURL() string {
	return s.lanBaseURL
}

func (s *Server) RegisterSub(sub string) {
	sub = strings.TrimSpace(sub)
	if sub == "" {
		return
	}
	shouldFetch := false
	now := time.Now()
	s.mu.Lock()
	_, existed := s.subSet[sub]
	s.subSet[sub] = struct{}{}
	if strings.TrimSpace(s.cfg.IPAttestURL) != "" {
		if !existed || (s.attestBySub[sub] == nil && now.Sub(s.attestAttempt[sub]) > 30*time.Second) {
			s.attestAttempt[sub] = now
			shouldFetch = true
		}
	}
	s.mu.Unlock()
	if shouldFetch {
		go s.RefreshAttest(context.Background(), sub)
	}
}

func (s *Server) KeepArchived(srcPath, storageID, objectKey, fileName string, sizeBytes int64) {
	if s.cacheRoot == "" || strings.TrimSpace(srcPath) == "" {
		return
	}
	ext := strings.ToLower(filepath.Ext(fileName))
	if _, ok := allowedMediaExts[ext]; !ok {
		return
	}
	if sizeBytes <= 0 {
		if info, err := os.Stat(srcPath); err == nil && !info.IsDir() {
			sizeBytes = info.Size()
		}
	}
	if s.cfg.CacheMaxBytes > 0 && sizeBytes > s.cfg.CacheMaxBytes {
		return
	}
	localID := makeLocalID("cache", storageID+"\x00"+normalizeObjectKey(objectKey))
	s.mu.RLock()
	inUse := s.activeStreams[localID] > 0
	s.mu.RUnlock()
	if inUse {
		return
	}
	dstPath := filepath.Join(s.cacheRoot, localID+ext)

	// Prefer same-volume hardlink via unique temp name, then atomic rename so existing cache stays intact on failure.
	nonce := make([]byte, 6)
	_, _ = rand.Read(nonce)
	tmpLink := filepath.Join(s.cacheRoot, fmt.Sprintf("%s.%s.lnk", localID, hex.EncodeToString(nonce)))
	if err := os.Link(srcPath, tmpLink); err == nil {
		if err := os.Rename(tmpLink, dstPath); err == nil {
			s.recordCachedEntry(localID, dstPath, storageID, objectKey, fileName, sizeBytes)
			return
		}
		_ = os.Remove(tmpLink)
	}

	// Cross-volume fallback: copy synchronously to a unique temp file before runner releases taskDir.
	if err := copyFileAtomicUnique(s.cacheRoot, localID, srcPath, dstPath); err != nil {
		s.logger.Warn("failed to retain archived file in LAN cache", "file", fileName, "error", err)
		return
	}
	s.recordCachedEntry(localID, dstPath, storageID, objectKey, fileName, sizeBytes)
}

func (s *Server) recordCachedEntry(localID, dstPath, storageID, objectKey, fileName string, sizeBytes int64) {
	info, err := os.Stat(dstPath)
	if err != nil || info.IsDir() {
		return
	}
	if sizeBytes <= 0 {
		sizeBytes = info.Size()
	}
	now := time.Now().Unix()
	entry := &Entry{
		LocalID:      localID,
		Path:         dstPath,
		RootDir:      s.cacheRoot,
		StorageID:    storageID,
		ObjectKey:    normalizeObjectKey(objectKey),
		FileName:     fileName,
		SizeBytes:    sizeBytes,
		ModTimeUnix:  info.ModTime().Unix(),
		LastAccessAt: now,
		Source:       "cache",
	}
	s.mu.Lock()
	s.entries[localID] = entry
	s.evictLocked(localID)
	s.saveCacheIndexLocked()
	s.mu.Unlock()
	s.logger.Info("retained file for LAN direct play", "localId", localID, "fileName", fileName, "sizeBytes", sizeBytes)
}

func (s *Server) evictLocked(protectID string) {
	s.evictLockedWithProtected(protectID, nil)
}

func (s *Server) evictLockedWithProtected(protectID string, extraProtected map[string]struct{}) {
	if s.cfg.CacheMaxBytes <= 0 || s.cacheRoot == "" {
		return
	}
	var total int64
	var cached []*Entry
	for _, entry := range s.entries {
		if entry.Source != "cache" {
			continue
		}
		total += entry.SizeBytes
		cached = append(cached, entry)
	}
	if total <= s.cfg.CacheMaxBytes {
		return
	}
	sort.Slice(cached, func(i, j int) bool {
		return cached[i].LastAccessAt < cached[j].LastAccessAt
	})
	for _, entry := range cached {
		if total <= s.cfg.CacheMaxBytes {
			break
		}
		if entry.LocalID == protectID || s.activeStreams[entry.LocalID] > 0 {
			continue
		}
		if _, protected := extraProtected[entry.LocalID]; protected {
			continue
		}
		if err := os.Remove(entry.Path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			continue
		}
		delete(s.entries, entry.LocalID)
		total -= entry.SizeBytes
	}
}

func (s *Server) ScanWatchDirs() {
	if len(s.watchRoots) == 0 {
		return
	}
	found := make(map[string]*Entry)
	now := time.Now().Unix()
	for _, root := range s.watchRoots {
		_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() || d.Type()&os.ModeSymlink != 0 {
				return nil
			}
			name := d.Name()
			lower := strings.ToLower(name)
			if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".!qb") || strings.HasSuffix(lower, ".aria2") || strings.HasSuffix(lower, ".tmp") {
				return nil
			}
			ext := strings.ToLower(filepath.Ext(name))
			if _, ok := allowedMediaExts[ext]; !ok {
				return nil
			}
			_, info, err := safeOpenCheck(root, path)
			if err != nil || info.IsDir() || info.Size() <= 0 {
				return nil
			}
			rel, err := filepath.Rel(root, path)
			if err != nil || strings.HasPrefix(rel, "..") {
				return nil
			}
			localID := makeLocalID("watch", root+"\x00"+filepath.ToSlash(rel))
			found[localID] = &Entry{
				LocalID:      localID,
				Path:         path,
				RootDir:      root,
				ObjectKey:    normalizeObjectKey(filepath.ToSlash(rel)),
				FileName:     name,
				SizeBytes:    info.Size(),
				ModTimeUnix:  info.ModTime().Unix(),
				LastAccessAt: now,
				Source:       "watch",
			}
			return nil
		})
	}
	s.mu.Lock()
	for id, entry := range s.entries {
		if entry.Source == "watch" {
			delete(s.entries, id)
		}
	}
	for id, entry := range found {
		s.entries[id] = entry
	}
	s.mu.Unlock()
}

func (s *Server) Resolve(sub string, req ResolveRequest) ResolveResponse {
	s.RegisterSub(sub)
	ipv4, ipv6 := s.currentAttestations(sub)
	resp := ResolveResponse{IPv4Attest: ipv4, IPv6Attest: ipv6}

	entry := s.matchEntry(req)
	if entry == nil {
		return resp
	}
	resolvedPath, info, err := safeOpenCheck(entry.RootDir, entry.Path)
	if err != nil || info.IsDir() {
		s.mu.Lock()
		if current := s.entries[entry.LocalID]; current == entry && entry.Source == "cache" {
			delete(s.entries, entry.LocalID)
			s.saveCacheIndexLocked()
		}
		s.mu.Unlock()
		return resp
	}
	_ = resolvedPath

	token, err := s.signToken(entry.LocalID, time.Now().Add(streamTokenTTL).Unix())
	if err != nil {
		return resp
	}
	resp.URL = fmt.Sprintf("%s/lan/v1/stream/%s/%s", s.lanBaseURL, token, url.PathEscape(entry.FileName))
	return resp
}

func (s *Server) matchEntry(req ResolveRequest) *Entry {
	wantRemote := normalizeObjectKey(req.RemoteID)
	wantPath := normalizeObjectKey(req.RemotePath)
	wantName := strings.TrimSpace(req.FileName)

	s.mu.RLock()
	defer s.mu.RUnlock()

	// Priority 1: exact storageId + objectKey/remotePath match (archived cache files).
	for _, entry := range s.entries {
		if entry.StorageID != "" && req.StorageID != "" && entry.StorageID == req.StorageID {
			if (wantRemote != "" && entry.ObjectKey == wantRemote) || (wantPath != "" && entry.ObjectKey == wantPath) {
				return entry
			}
		}
	}
	// Priority 2: relative path suffix match on watch dirs.
	for _, entry := range s.entries {
		if entry.Source == "watch" && entry.ObjectKey != "" {
			if (wantPath != "" && (entry.ObjectKey == wantPath || strings.HasSuffix(wantPath, "/"+entry.ObjectKey))) ||
				(wantRemote != "" && (entry.ObjectKey == wantRemote || strings.HasSuffix(wantRemote, "/"+entry.ObjectKey))) {
				return entry
			}
		}
	}
	// Priority 3: exact fileName + sizeBytes match (for >= 1 MiB files).
	if wantName != "" && req.SizeBytes >= minFuzzyMatchBytes {
		for _, entry := range s.entries {
			if entry.FileName == wantName && entry.SizeBytes == req.SizeBytes {
				return entry
			}
		}
	}
	return nil
}

func (s *Server) currentAttestations(sub string) (*IPAttestation, *IPAttestation) {
	s.mu.RLock()
	cached := s.attestBySub[sub]
	if cached == nil {
		s.mu.RUnlock()
		return nil, nil
	}
	ipv4, ipv6 := cached.ipv4, cached.ipv6
	s.mu.RUnlock()
	return ipv4, ipv6
}

func (s *Server) RefreshAttest(ctx context.Context, sub string) {
	attestURL := strings.TrimSpace(s.cfg.IPAttestURL)
	if attestURL == "" || strings.TrimSpace(sub) == "" {
		return
	}
	parsed, err := url.Parse(attestURL)
	if err != nil {
		return
	}
	q := parsed.Query()
	q.Set("sub", sub)
	parsed.RawQuery = q.Encode()
	target := parsed.String()

	var ipv4, ipv6 *IPAttestation
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		ipv4 = fetchAttestation(ctx, target, "tcp4")
	}()
	go func() {
		defer wg.Done()
		ipv6 = fetchAttestation(ctx, target, "tcp6")
	}()
	wg.Wait()

	if ipv4 != nil && ipv4.Country != "" && ipv4.Country != "CN" {
		s.logger.Warn("LAN IPv4 attestation returned non-CN country (proxy/TUN may be intercepting direct traffic)", "country", ipv4.Country)
	}
	if ipv6 != nil && ipv6.Country != "" && ipv6.Country != "CN" {
		s.logger.Warn("LAN IPv6 attestation returned non-CN country (proxy/TUN may be intercepting direct traffic)", "country", ipv6.Country)
	}
	if ipv4 == nil && ipv6 == nil {
		return
	}
	s.mu.Lock()
	s.attestBySub[sub] = &attestCache{ipv4: ipv4, ipv6: ipv6, updatedAt: time.Now()}
	s.mu.Unlock()
}

func fetchAttestation(parent context.Context, target, network string) *IPAttestation {
	ctx, cancel := context.WithTimeout(parent, attestTimeout)
	defer cancel()
	dialer := &net.Dialer{Timeout: attestTimeout}
	transport := &http.Transport{
		Proxy: nil, // Bypass system HTTP/HTTPS proxy to detect true home broadband exit IP.
		DialContext: func(ctx context.Context, _, addr string) (net.Conn, error) {
			return dialer.DialContext(ctx, network, addr)
		},
		DisableKeepAlives: true,
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: attestTimeout}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "Airtrove-Downloader-LAN/1.0")
	resp, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var out IPAttestation
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&out); err != nil {
		return nil
	}
	if out.IP == "" || out.Sig == "" || out.Sub == "" {
		return nil
	}
	return &out
}

func (s *Server) signToken(localID string, exp int64) (string, error) {
	payload, err := json.Marshal(struct {
		LocalID string `json:"lid"`
		Exp     int64  `json:"exp"`
	}{LocalID: localID, Exp: exp})
	if err != nil {
		return "", err
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(payload)
	mac := hmac.New(sha256.New, s.signingKey)
	_, _ = mac.Write([]byte(payloadB64))
	sigB64 := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return payloadB64 + "." + sigB64, nil
}

func (s *Server) verifyToken(token string, now int64) (string, bool) {
	payloadB64, sigB64, ok := strings.Cut(token, ".")
	if !ok || payloadB64 == "" || sigB64 == "" {
		return "", false
	}
	sig, err := base64.RawURLEncoding.DecodeString(sigB64)
	if err != nil {
		return "", false
	}
	mac := hmac.New(sha256.New, s.signingKey)
	_, _ = mac.Write([]byte(payloadB64))
	if !hmac.Equal(sig, mac.Sum(nil)) {
		return "", false
	}
	raw, err := base64.RawURLEncoding.DecodeString(payloadB64)
	if err != nil {
		return "", false
	}
	var claims struct {
		LocalID string `json:"lid"`
		Exp     int64  `json:"exp"`
	}
	if err := json.Unmarshal(raw, &claims); err != nil || claims.LocalID == "" || claims.Exp < now {
		return "", false
	}
	return claims.LocalID, true
}

func (s *Server) loadCacheIndex() {
	if s.cacheRoot == "" {
		return
	}
	raw, err := os.ReadFile(filepath.Join(s.cacheRoot, indexFileName))
	if err != nil {
		return
	}
	var list []*Entry
	if err := json.Unmarshal(raw, &list); err != nil {
		return
	}
	for _, entry := range list {
		if entry == nil || entry.LocalID == "" || entry.Source != "cache" {
			continue
		}
		entry.RootDir = s.cacheRoot
		if _, info, err := safeOpenCheck(s.cacheRoot, entry.Path); err == nil && !info.IsDir() {
			s.entries[entry.LocalID] = entry
		}
	}
}

func (s *Server) saveCacheIndexLocked() {
	if s.cacheRoot == "" {
		return
	}
	var list []*Entry
	for _, entry := range s.entries {
		if entry.Source == "cache" {
			list = append(list, entry)
		}
	}
	slices.SortFunc(list, func(a, b *Entry) int {
		return strings.Compare(a.LocalID, b.LocalID)
	})
	raw, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return
	}
	target := filepath.Join(s.cacheRoot, indexFileName)
	tmp := target + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err == nil {
		_ = os.Rename(tmp, target)
	}
}

func makeLocalID(prefix, key string) string {
	sum := sha256.Sum256([]byte(prefix + ":" + key))
	return hex.EncodeToString(sum[:12])
}

func normalizeObjectKey(key string) string {
	trimmed := strings.TrimSpace(strings.ReplaceAll(key, "\\", "/"))
	trimmed = strings.TrimLeft(trimmed, "/")
	if strings.HasPrefix(trimmed, "folder-id:") {
		if idx := strings.Index(trimmed, "/"); idx > 10 {
			trimmed = trimmed[idx+1:]
		}
	}
	return trimmed
}

func safeOpenCheck(rootDir, targetPath string) (string, os.FileInfo, error) {
	if rootDir == "" || targetPath == "" {
		return "", nil, errors.New("empty path")
	}
	resolvedRoot, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		return "", nil, err
	}
	resolvedTarget, err := filepath.EvalSymlinks(targetPath)
	if err != nil {
		return "", nil, err
	}
	rel, err := filepath.Rel(resolvedRoot, resolvedTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
		return "", nil, errors.New("path escapes allowed root")
	}
	info, err := os.Stat(resolvedTarget)
	if err != nil {
		return "", nil, err
	}
	return resolvedTarget, info, nil
}

func copyFileAtomicUnique(dir, localID, src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.CreateTemp(dir, localID+".*.tmp")
	if err != nil {
		return err
	}
	tmp := out.Name()
	_, copyErr := io.Copy(out, in)
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(tmp)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(tmp)
		return closeErr
	}
	if err := os.Rename(tmp, dst); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
