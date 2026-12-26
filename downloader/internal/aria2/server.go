package aria2

import (
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/bonaysoft/airtrove/downloader/internal/engine"
	"github.com/bonaysoft/airtrove/downloader/internal/protocol"
)

const (
	StatusActive   = protocol.Aria2StatusStatusActive
	StatusWaiting  = protocol.Aria2StatusStatusWaiting
	StatusPaused   = protocol.Aria2StatusStatusPaused
	StatusError    = protocol.Aria2StatusStatusError
	StatusComplete = protocol.Aria2StatusStatusComplete
	StatusRemoved  = protocol.Aria2StatusStatusRemoved
)

const (
	OnDownloadStart      = "aria2.onDownloadStart"
	OnDownloadPause      = "aria2.onDownloadPause"
	OnDownloadStop       = "aria2.onDownloadStop"
	OnDownloadComplete   = "aria2.onDownloadComplete"
	OnDownloadError      = "aria2.onDownloadError"
	OnBtDownloadComplete = "aria2.onBtDownloadComplete"
)

var readMethods = []string{
	"aria2.tellStatus",
	"aria2.tellActive",
	"aria2.tellWaiting",
	"aria2.tellStopped",
	"aria2.getFiles",
	"aria2.getPeers",
	"aria2.getServers",
	"aria2.getUris",
	"aria2.getOption",
	"aria2.getGlobalOption",
	"aria2.getGlobalStat",
	"aria2.getVersion",
	"aria2.getSessionInfo",
	"airtrove.getPieceHashes",
	"system.multicall",
	"system.listMethods",
	"system.listNotifications",
}

var lanMethods = []string{
	"airtrove.lanResolve",
	"airtrove.lanPrefetch",
	"airtrove.lanCacheStatus",
	"airtrove.lanPrefetchCancel",
}

var writeMethods = []string{
	"aria2.addUri",
	"aria2.addTorrent",
	"aria2.addMetalink",
	"aria2.remove",
	"aria2.forceRemove",
	"aria2.pause",
	"aria2.pauseAll",
	"aria2.forcePause",
	"aria2.forcePauseAll",
	"aria2.unpause",
	"aria2.unpauseAll",
	"aria2.changePosition",
	"aria2.changeUri",
	"aria2.changeOption",
	"aria2.changeGlobalOption",
	"aria2.purgeDownloadResult",
	"aria2.removeDownloadResult",
	"aria2.saveSession",
	"aria2.shutdown",
	"aria2.forceShutdown",
}

var notifications = []string{
	OnDownloadStart,
	OnDownloadPause,
	OnDownloadStop,
	OnDownloadComplete,
	OnDownloadError,
	OnBtDownloadComplete,
}

type Download struct {
	ID              string
	Status          protocol.Aria2StatusStatus
	Dir             string
	TotalLength     int64
	CompletedLength int64
	DownloadSpeed   int64
	ErrorMessage    string
	Detail          *engine.Detail
}

type Source interface {
	Downloads() []Download
	StoppedTotal() int
	DownloadDir() string
	Disk() (Disk, bool)
	MaxConcurrentTasks() int
}

type Server struct {
	Source            Source
	Version           string
	SessionID         string
	LanResolve        func(params []json.RawMessage) (any, *Error)
	LanPrefetch       func(params []json.RawMessage) (any, *Error)
	LanCacheStatus    func(params []json.RawMessage) (any, *Error)
	LanPrefetchCancel func(params []json.RawMessage) (any, *Error)
}

type Error struct {
	Code    int
	Message string
}

func (e *Error) Error() string { return e.Message }

func GID(downloadID string) string {
	sum := sha256.Sum256([]byte(downloadID))
	return hex.EncodeToString(sum[:8])
}

func Notification(method, downloadID string) protocol.RpcNotification {
	return protocol.RpcNotification{
		Jsonrpc: "2.0",
		Method:  method,
		Params:  []protocol.Aria2Event{{Gid: GID(downloadID)}},
	}
}

func (s *Server) Respond(req protocol.RpcRequest) any {
	result, err := s.Call(req.Method, req.Params)
	if err != nil {
		return protocol.RpcErrorResponse{Jsonrpc: "2.0", ID: req.ID, Error: protocol.RpcError{Code: err.Code, Message: err.Message}}
	}
	return protocol.RpcResult{Jsonrpc: "2.0", ID: req.ID, Result: result}
}

func (s *Server) Call(method string, params []json.RawMessage) (any, *Error) {
	params = withoutToken(params)
	switch method {
	case "aria2.tellStatus":
		var gid string
		var keys []string
		if err := bind(params, &gid, &keys); err != nil {
			return nil, err
		}
		d, err := s.find(gid)
		if err != nil {
			return nil, err
		}
		return pick(Status(d), keys), nil
	case "aria2.tellActive":
		var keys []string
		if err := bind(params, &keys); err != nil {
			return nil, err
		}
		return s.tell(s.matching(StatusActive), keys), nil
	case "aria2.tellWaiting":
		return s.tellPage(params, StatusWaiting, StatusPaused)
	case "aria2.tellStopped":
		return s.tellPage(params, StatusComplete, StatusError, StatusRemoved)
	case "aria2.getFiles":
		return s.withDownload(params, func(d Download) any { return files(d) })
	case "aria2.getPeers":
		return s.withDownload(params, func(d Download) any { return peers(d) })
	case "aria2.getServers":
		return s.withDownload(params, func(d Download) any { return servers(d) })
	case "aria2.getUris":
		return s.withDownload(params, func(d Download) any {
			out := []protocol.Aria2URI{}
			if f := files(d); len(f) > 0 {
				out = f[0].Uris
			}
			return out
		})
	case "airtrove.getPieceHashes":
		return s.pieceHashes(params)
	case "airtrove.lanResolve":
		if s.LanResolve == nil {
			return nil, &Error{Code: 1, Message: "LAN direct play is not enabled on this node"}
		}
		return s.LanResolve(params)
	case "airtrove.lanPrefetch":
		if s.LanPrefetch == nil {
			return nil, &Error{Code: 1, Message: "LAN direct play is not enabled on this node"}
		}
		return s.LanPrefetch(params)
	case "airtrove.lanCacheStatus":
		if s.LanCacheStatus == nil {
			return nil, &Error{Code: 1, Message: "LAN direct play is not enabled on this node"}
		}
		return s.LanCacheStatus(params)
	case "airtrove.lanPrefetchCancel":
		if s.LanPrefetchCancel == nil {
			return nil, &Error{Code: 1, Message: "LAN direct play is not enabled on this node"}
		}
		return s.LanPrefetchCancel(params)
	case "aria2.getOption":
		return s.withDownload(params, func(d Download) any { return map[string]string{"dir": d.Dir} })
	case "aria2.getGlobalOption":
		return map[string]string{"dir": s.Source.DownloadDir()}, nil
	case "aria2.getGlobalStat":
		return s.globalStat(), nil
	case "aria2.getVersion":
		return protocol.Aria2Version{Version: s.Version, EnabledFeatures: []string{"BitTorrent", "HTTPS"}}, nil
	case "aria2.getSessionInfo":
		return protocol.Aria2SessionInfo{SessionID: s.SessionID}, nil
	case "system.multicall":
		return s.multicall(params)
	case "system.listMethods":
		return slices.Concat(readMethods, lanMethods, writeMethods), nil
	case "system.listNotifications":
		return notifications, nil
	}
	if slices.Contains(writeMethods, method) {
		return nil, &Error{Code: 1, Message: method + " is refused: a download on this node is started, paused and removed only by its instance"}
	}
	return nil, &Error{Code: 1, Message: "No such method: " + method}
}

func (s *Server) multicall(params []json.RawMessage) (any, *Error) {
	var calls []struct {
		MethodName string            `json:"methodName"`
		Params     []json.RawMessage `json:"params"`
	}
	if err := bind(params, &calls); err != nil {
		return nil, err
	}
	out := make([]any, 0, len(calls))
	for _, call := range calls {
		if call.MethodName == "system.multicall" {
			out = append(out, map[string]any{"code": 1, "message": "Recursive system.multicall forbidden."})
			continue
		}
		result, err := s.Call(call.MethodName, call.Params)
		if err != nil {
			out = append(out, map[string]any{"code": err.Code, "message": err.Message})
			continue
		}
		out = append(out, []any{result})
	}
	return out, nil
}

func (s *Server) pieceHashes(params []json.RawMessage) (any, *Error) {
	var gid string
	var indexes []int
	if err := bind(params, &gid, &indexes); err != nil {
		return nil, err
	}
	d, err := s.find(gid)
	if err != nil {
		return nil, err
	}
	var hashes []byte
	if d.Detail != nil {
		hashes = d.Detail.PieceHashes
	}
	out := make([]string, 0, len(indexes))
	for _, index := range indexes {
		if index < 0 || index >= len(hashes)/sha1.Size {
			return nil, &Error{Code: 1, Message: fmt.Sprintf("No SHA-1 is known for piece %d of GID %s", index, gid)}
		}
		out = append(out, hex.EncodeToString(hashes[index*sha1.Size:(index+1)*sha1.Size]))
	}
	return out, nil
}

func (s *Server) withDownload(params []json.RawMessage, answer func(Download) any) (any, *Error) {
	var gid string
	if err := bind(params, &gid); err != nil {
		return nil, err
	}
	d, err := s.find(gid)
	if err != nil {
		return nil, err
	}
	return answer(d), nil
}

func (s *Server) tellPage(params []json.RawMessage, statuses ...protocol.Aria2StatusStatus) (any, *Error) {
	var offset, num int
	var keys []string
	if err := bind(params, &offset, &num, &keys); err != nil {
		return nil, err
	}
	return s.tell(window(s.matching(statuses...), offset, num), keys), nil
}

func (s *Server) tell(downloads []Download, keys []string) []map[string]any {
	out := make([]map[string]any, 0, len(downloads))
	for _, d := range downloads {
		out = append(out, pick(Status(d), keys))
	}
	return out
}

func (s *Server) matching(statuses ...protocol.Aria2StatusStatus) []Download {
	var out []Download
	for _, d := range s.Source.Downloads() {
		if slices.Contains(statuses, d.Status) {
			out = append(out, d)
		}
	}
	return out
}

func (s *Server) find(gid string) (Download, *Error) {
	for _, d := range s.Source.Downloads() {
		if GID(d.ID) == gid {
			return d, nil
		}
	}
	return Download{}, &Error{Code: 1, Message: fmt.Sprintf("GID %s is not found", gid)}
}

func (s *Server) globalStat() protocol.Aria2GlobalStat {
	var down, up int64
	counts := map[protocol.Aria2StatusStatus]int{}
	for _, d := range s.Source.Downloads() {
		counts[d.Status]++
		if d.Status == StatusActive {
			down += d.DownloadSpeed
			up += uploadSpeed(d)
		}
	}
	stopped := counts[StatusComplete] + counts[StatusError] + counts[StatusRemoved]
	out := protocol.Aria2GlobalStat{
		DownloadSpeed:              number(down),
		UploadSpeed:                number(up),
		NumActive:                  number(int64(counts[StatusActive])),
		NumWaiting:                 number(int64(counts[StatusWaiting] + counts[StatusPaused])),
		NumStopped:                 number(int64(stopped)),
		NumStoppedTotal:            number(int64(max(stopped, s.Source.StoppedTotal()))),
		AirtroveMaxConcurrentTasks: number(int64(s.Source.MaxConcurrentTasks())),
	}
	if disk, ok := s.Source.Disk(); ok {
		out.AirtroveDiskFree = number(disk.Free)
		out.AirtroveDiskTotal = number(disk.Total)
	}
	return out
}

func Status(d Download) protocol.Aria2Status {
	out := protocol.Aria2Status{
		Gid:             GID(d.ID),
		Status:          d.Status,
		TotalLength:     number(d.TotalLength),
		CompletedLength: number(d.CompletedLength),
		UploadLength:    number(0),
		DownloadSpeed:   number(0),
		UploadSpeed:     number(0),
		Connections:     number(0),
		Dir:             d.Dir,
		Files:           files(d),
	}
	if d.Status == StatusActive {
		out.DownloadSpeed = number(d.DownloadSpeed)
		out.UploadSpeed = number(uploadSpeed(d))
	}
	if d.Status == StatusError {
		out.ErrorCode = number(1)
		out.ErrorMessage = d.ErrorMessage
	}
	detail := d.Detail
	if detail == nil {
		return out
	}
	if d.Status == StatusActive {
		out.Connections = number(int64(detail.Connections))
	}
	out.UploadLength = number(detail.UploadBytes)
	if detail.PieceLength > 0 {
		out.PieceLength = number(detail.PieceLength)
		out.NumPieces = number(int64(len(detail.Pieces)))
		out.Bitfield = Bitfield(detail.Pieces)
	}
	if detail.InfoHash != "" {
		out.InfoHash = detail.InfoHash
		out.NumSeeders = number(int64(detail.Seeders))
		out.Seeder = boolean(len(detail.Pieces) > 0 && !slices.Contains(detail.Pieces, false))
		out.Bittorrent = &protocol.Aria2Bittorrent{}
		if detail.Name != "" {
			out.Bittorrent.Info = &protocol.Aria2BittorrentInfo{Name: detail.Name}
			out.Bittorrent.Mode = protocol.Aria2BittorrentModeSingle
			if len(detail.Files) > 1 {
				out.Bittorrent.Mode = protocol.Aria2BittorrentModeMulti
			}
		}
	}
	return out
}

func files(d Download) []protocol.Aria2File {
	out := []protocol.Aria2File{}
	if d.Detail == nil {
		return out
	}
	for i, f := range d.Detail.Files {
		uris := make([]protocol.Aria2URI, 0, len(f.URIs))
		for _, uri := range f.URIs {
			uris = append(uris, protocol.Aria2URI{URI: uri, Status: protocol.Aria2URIStatusUsed})
		}
		out = append(out, protocol.Aria2File{
			Index:           number(int64(i + 1)),
			Path:            f.Path,
			Length:          number(f.Length),
			CompletedLength: number(f.Completed),
			Selected:        protocol.Aria2BoolTrue,
			Uris:            uris,
		})
	}
	return out
}

func peers(d Download) []protocol.Aria2Peer {
	out := []protocol.Aria2Peer{}
	if d.Detail == nil {
		return out
	}
	numPieces := len(d.Detail.Pieces)
	for _, p := range d.Detail.Peers {
		held := make([]bool, numPieces)
		for i := range min(p.PiecesHeld, numPieces) {
			held[i] = true
		}
		out = append(out, protocol.Aria2Peer{
			PeerID:        PeerID(p.PeerID),
			IP:            p.IP,
			Port:          number(int64(p.Port)),
			Bitfield:      Bitfield(held),
			DownloadSpeed: number(p.DownloadSpeed),
			UploadSpeed:   number(p.UploadSpeed),
			Seeder:        boolean(numPieces > 0 && p.PiecesHeld >= numPieces),
		})
	}
	return out
}

func servers(d Download) []protocol.Aria2FileServers {
	out := []protocol.Aria2FileServers{}
	if d.Detail == nil || len(d.Detail.Servers) == 0 || d.Status != StatusActive {
		return out
	}
	connections := make([]protocol.Aria2ServerConnection, 0, len(d.Detail.Servers))
	for _, server := range d.Detail.Servers {
		connections = append(connections, protocol.Aria2ServerConnection{
			URI:           server.URI,
			CurrentURI:    server.URI,
			DownloadSpeed: number(server.DownloadSpeed),
		})
	}
	return append(out, protocol.Aria2FileServers{Index: number(1), Servers: connections})
}

func uploadSpeed(d Download) int64 {
	if d.Detail == nil {
		return 0
	}
	var total int64
	for _, p := range d.Detail.Peers {
		total += p.UploadSpeed
	}
	return total
}

func Bitfield(pieces []bool) string {
	if len(pieces) == 0 {
		return ""
	}
	raw := make([]byte, (len(pieces)+7)/8)
	for i, have := range pieces {
		if have {
			raw[i/8] |= 0x80 >> (i % 8)
		}
	}
	return hex.EncodeToString(raw)
}

func PeerID(id [20]byte) string {
	var b strings.Builder
	for _, c := range id {
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' {
			b.WriteByte(c)
			continue
		}
		fmt.Fprintf(&b, "%%%02X", c)
	}
	return b.String()
}

func window(list []Download, offset, num int) []Download {
	if num <= 0 || len(list) == 0 {
		return []Download{}
	}
	if offset < 0 {
		start := len(list) + offset
		if start < 0 {
			return []Download{}
		}
		out := make([]Download, 0, num)
		for i := start; i >= 0 && len(out) < num; i-- {
			out = append(out, list[i])
		}
		return out
	}
	if offset >= len(list) {
		return []Download{}
	}
	return list[offset:min(len(list), offset+num)]
}

func pick(status protocol.Aria2Status, keys []string) map[string]any {
	raw, _ := json.Marshal(status)
	var all map[string]any
	_ = json.Unmarshal(raw, &all)
	if len(keys) == 0 {
		return all
	}
	out := make(map[string]any, len(keys))
	for _, key := range keys {
		if v, ok := all[key]; ok {
			out[key] = v
		}
	}
	return out
}

func number(n int64) protocol.Aria2Number {
	return protocol.Aria2Number(strconv.FormatInt(n, 10))
}

func boolean(v bool) protocol.Aria2Bool {
	if v {
		return protocol.Aria2BoolTrue
	}
	return protocol.Aria2BoolFalse
}

func withoutToken(params []json.RawMessage) []json.RawMessage {
	if len(params) == 0 {
		return params
	}
	var first string
	if json.Unmarshal(params[0], &first) == nil && strings.HasPrefix(first, "token:") {
		return params[1:]
	}
	return params
}

func bind(params []json.RawMessage, into ...any) *Error {
	for i, raw := range params {
		if i >= len(into) {
			break
		}
		if err := json.Unmarshal(raw, into[i]); err != nil {
			return &Error{Code: 1, Message: fmt.Sprintf("Invalid argument #%d: %v", i+1, err)}
		}
	}
	return nil
}
