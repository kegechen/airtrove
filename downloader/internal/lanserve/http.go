package lanserve

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

func (s *Server) Listen() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ln != nil {
		return nil
	}
	ln, err := net.Listen("tcp", s.cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen LAN server on %s: %w", s.cfg.ListenAddr, err)
	}
	s.ln = ln
	return nil
}

func (s *Server) Close() error {
	s.mu.Lock()
	ln := s.ln
	s.ln = nil
	s.mu.Unlock()
	if ln != nil {
		return ln.Close()
	}
	return nil
}

func (s *Server) Run(ctx context.Context) error {
	if err := s.Listen(); err != nil {
		return err
	}
	s.mu.Lock()
	ln := s.ln
	s.ln = nil
	s.mu.Unlock()
	if ln == nil {
		return errors.New("LAN listener already closed")
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/lan/v1/health", s.handleHealth)
	mux.HandleFunc("/lan/v1/stream/", s.handleStream)

	srv := &http.Server{
		Addr:              s.cfg.ListenAddr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	s.logger.Info("LAN direct play HTTP server listening",
		"listen", ln.Addr().String(),
		"lanUrl", s.lanBaseURL,
		"cacheDir", s.cacheRoot,
		"prefetchConcurrency", s.prefetch.workers,
		"perStorageConcurrency", s.prefetch.perStorageLimit,
		"watchDirs", len(s.watchRoots),
	)

	runCtx, runCancel := context.WithCancel(ctx)
	defer runCancel()

	go s.runBackgroundLoops(runCtx)
	s.prefetch.startWorkers(runCtx)

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case <-ctx.Done():
		runCancel()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
		s.prefetch.waitWorkers()
		return nil
	case err := <-errCh:
		runCancel()
		s.prefetch.waitWorkers()
		return err
	}
}

func (s *Server) runBackgroundLoops(ctx context.Context) {
	attestTicker := time.NewTicker(attestInterval)
	watchTicker := time.NewTicker(watchScanInterval)
	defer attestTicker.Stop()
	defer watchTicker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-attestTicker.C:
			s.mu.RLock()
			subs := make([]string, 0, len(s.subSet))
			for sub := range s.subSet {
				subs = append(subs, sub)
			}
			s.mu.RUnlock()
			for _, sub := range subs {
				s.RefreshAttest(ctx, sub)
			}
		case <-watchTicker.C:
			s.ScanWatchDirs()
		}
	}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/lan/v1/health", s.handleHealth)
	mux.HandleFunc("/lan/v1/stream/", s.handleStream)
	return mux
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write([]byte(`{"ok":true}`))
	}
}

func (s *Server) handleStream(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/lan/v1/stream/")
	token, _, _ := strings.Cut(rest, "/")
	localID, ok := s.verifyToken(token, time.Now().Unix())
	if !ok {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	s.mu.Lock()
	entry := s.entries[localID]
	if entry == nil {
		s.mu.Unlock()
		http.NotFound(w, r)
		return
	}
	s.activeStreams[localID]++
	entry.LastAccessAt = time.Now().Unix()
	rootDir := entry.RootDir
	filePath := entry.Path
	fileName := entry.FileName
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if n := s.activeStreams[localID]; n <= 1 {
			delete(s.activeStreams, localID)
		} else {
			s.activeStreams[localID] = n - 1
		}
		s.mu.Unlock()
	}()

	resolvedPath, info, err := safeOpenCheck(rootDir, filePath)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(resolvedPath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()

	contentType := "application/octet-stream"
	if mapped, ok := allowedMediaExts[strings.ToLower(filepath.Ext(fileName))]; ok {
		contentType = mapped
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, no-store")
	rangeHdr := strings.TrimSpace(r.Header.Get("Range"))
	if r.Method == http.MethodGet && (rangeHdr == "" || strings.HasPrefix(rangeHdr, "bytes=0-")) {
		s.logger.Info("serving LAN direct play stream",
			"remote", r.RemoteAddr,
			"localId", localID,
			"fileName", fileName,
			"range", rangeHdr,
		)
	}
	// Never pass untrusted URL filename to ServeContent; pass empty name since Content-Type is already set.
	http.ServeContent(w, r, "", info.ModTime(), f)
}

func resolveLanBaseURL(explicit, listenAddr string) (string, error) {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		parsed, err := url.Parse(trimmed)
		if err != nil || parsed.Scheme != "http" || parsed.Host == "" || parsed.User != nil || (parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.Fragment != "" {
			return "", fmt.Errorf("invalid LAN_URL %q: must be http://<private-ipv4>:<port>", trimmed)
		}
		ip := net.ParseIP(parsed.Hostname())
		if !isRFC1918IPv4(ip) {
			return "", fmt.Errorf("invalid LAN_URL %q: host must be an RFC1918 private IPv4 literal", trimmed)
		}
		port, err := strconv.Atoi(parsed.Port())
		if err != nil || port < 1024 || port > 65535 {
			return "", fmt.Errorf("invalid LAN_URL %q: port must be between 1024 and 65535", trimmed)
		}
		return fmt.Sprintf("http://%s:%d", ip.To4().String(), port), nil
	}

	_, portStr, err := net.SplitHostPort(listenAddr)
	if err != nil {
		return "", fmt.Errorf("parse LAN_LISTEN %q: %w", listenAddr, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1024 || port > 65535 {
		return "", fmt.Errorf("LAN_LISTEN port must be between 1024 and 65535, got %q", portStr)
	}
	ip, err := detectPrimaryLanIPv4()
	if err != nil {
		return "", fmt.Errorf("detect LAN IPv4 (set LAN_URL explicitly): %w", err)
	}
	return fmt.Sprintf("http://%s:%d", ip.String(), port), nil
}

func detectPrimaryLanIPv4() (net.IP, error) {
	conn, err := net.DialTimeout("udp4", "223.5.5.5:53", 2*time.Second)
	if err == nil {
		defer conn.Close()
		if local, ok := conn.LocalAddr().(*net.UDPAddr); ok && isRFC1918IPv4(local.IP) {
			return local.IP.To4(), nil
		}
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			ipNet, ok := addr.(*net.IPNet)
			if ok && isRFC1918IPv4(ipNet.IP) {
				return ipNet.IP.To4(), nil
			}
		}
	}
	return nil, errors.New("no RFC1918 private IPv4 address found")
}

func isRFC1918IPv4(ip net.IP) bool {
	if ip == nil {
		return false
	}
	v4 := ip.To4()
	if v4 == nil {
		return false
	}
	switch {
	case v4[0] == 10:
		return true
	case v4[0] == 172 && v4[1] >= 16 && v4[1] <= 31:
		return true
	case v4[0] == 192 && v4[1] == 168:
		return true
	default:
		return false
	}
}
