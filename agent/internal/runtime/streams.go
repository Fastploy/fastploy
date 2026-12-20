package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/fastploy/fastploy/agent/internal/initproc"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// Prefix is where agent:80 serves the runtime's streams, which the control plane reaches through
// the gateway's /server/{serverId}/agent/{path}.
const Prefix = "/v1/runtime/"

const (
	// maxLogStreams, maxExecStreams, maxForwardStreams and maxArchiveStreams cap the streams of each kind at once, so
	// log follows never take the room of a terminal or a database tunnel.
	maxLogStreams     = 64
	maxExecStreams    = 32
	maxForwardStreams = 32
	maxArchiveStreams = 8
	// execRequestWait is how long an exec stream waits for its first frame.
	execRequestWait = 10 * time.Second
	maxExecRequest  = 64 << 10
)

// Streams serves the runtime's streams for a reconciler: the containers' state, their statistics, their logs, exec,
// port forwards and archives of their files, archives of volumes no container binds, and the digest an image's tag
// names (POST images/resolve).
type Streams struct {
	Reconciler *Reconciler
	// Tasks are the tasks whose logs tasks/{id}/logs serves; nil serves none.
	Tasks *Tasks
	// Builds are the builds whose logs builds/{id}/logs serves; nil serves none.
	Builds *Builds
	// Volumes reads volumes no container binds for volumes/{volume}/archive; nil serves none.
	Volumes VolumeArchives
	// Stats are where the stats stream reads; each empty path is the system's (SystemStatsPaths).
	Stats StatsPaths
	// Dial opens a TCP connection inside the network namespace of a container's process; DialInNetns when nil.
	Dial func(ctx context.Context, pid int, address string) (net.Conn, error)
	// Proc is where the host's proc file system is mounted, whose <pid>/root is a container's root; /proc when empty.
	Proc string
	// Images resolves images/resolve with the credentials Open opens; nil serves none.
	Images   ImageResolver
	Open     func(sealed []byte) ([]byte, error)
	logs     chan struct{}
	execs    chan struct{}
	forwards chan struct{}
	archives chan struct{}
	once     sync.Once
}

func (s *Streams) init() {
	s.logs, s.execs = make(chan struct{}, maxLogStreams), make(chan struct{}, maxExecStreams)
	s.forwards, s.archives = make(chan struct{}, maxForwardStreams), make(chan struct{}, maxArchiveStreams)
	if s.Dial == nil {
		s.Dial = DialInNetns
	}
	if s.Proc == "" {
		s.Proc = "/proc"
	}
	system := SystemStatsPaths()
	s.Stats.Cgroups = valueOr(s.Stats.Cgroups, system.Cgroups)
	s.Stats.Proc = valueOr(s.Stats.Proc, system.Proc)
	s.Stats.Sys = valueOr(s.Stats.Sys, system.Sys)
	s.Stats.Volumes = valueOr(s.Stats.Volumes, system.Volumes)
	if s.Stats.Disk == (volumes.Paths{}) {
		s.Stats.Disk = system.Disk
	}
}

func valueOr(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func (s *Streams) ServeHTTP(response http.ResponseWriter, request *http.Request) {
	s.once.Do(s.init)
	path := strings.TrimPrefix(request.URL.Path, Prefix)
	if path == resolvePath {
		s.resolveImage(response, request)
		return
	}
	if request.Method != http.MethodGet {
		http.Error(response, "Only GET is served here.", http.StatusMethodNotAllowed)
		return
	}
	switch {
	case path == "containers":
		writeJSON(response, s.Reconciler.Status())
	case path == "stats":
		s.stats(response)
	case strings.HasPrefix(path, "tasks/"):
		s.task(response, request, strings.TrimPrefix(path, "tasks/"))
	case strings.HasPrefix(path, "builds/"):
		s.build(response, request, strings.TrimPrefix(path, "builds/"))
	case strings.HasPrefix(path, "volumes/"):
		s.volumeArchive(response, request, strings.TrimPrefix(path, "volumes/"))
	default:
		s.container(response, request, path)
	}
}

func (s *Streams) stats(response http.ResponseWriter) {
	var containers []StatsContainer
	for _, container := range s.Reconciler.Status().Containers {
		if container.Phase != v1.PhaseStarting && container.Phase != v1.PhaseRunning {
			continue
		}
		running := StatsContainer{ID: container.ID, StartedAt: container.StartedAt}
		if replica, ok := s.Reconciler.Replica(container.ID); ok {
			for _, volume := range replica.Spec.Volumes {
				running.Volumes = append(running.Volumes, volume.Volume)
			}
		}
		containers = append(containers, running)
	}
	writeJSON(response, Stats(s.Stats, containers, s.Reconciler.Now()))
}

// container serves containers/{id}/logs, exec, forward and archive.
func (s *Streams) container(response http.ResponseWriter, request *http.Request, path string) {
	rest, ok := strings.CutPrefix(path, "containers/")
	id, stream, found := strings.Cut(rest, "/")
	if !ok || !found || !replicaID.MatchString(id) {
		http.NotFound(response, request)
		return
	}
	replica, ok := s.Reconciler.Replica(id)
	if !ok && stream == "logs" {
		s.retiredLogs(response, request, id)
		return
	}
	if !ok {
		http.Error(response, "This Server holds no such Replica.", http.StatusNotFound)
		return
	}
	switch stream {
	case "logs":
		if inEnvironment(response, request, replica) {
			limited(s.logs, response, func() { s.serveLogsUntil(response, request, id, nil, false) })
		}
	case "exec":
		limited(s.execs, response, func() { s.serveExec(response, request, replica) })
	case "forward":
		s.forward(response, request, replica)
	case "archive":
		s.archive(response, request, replica)
	default:
		http.NotFound(response, request)
	}
}

// retiredLogs serves the log of a Replica that left the document while the Server keeps it: a follow ends once its
// container is gone and the log was read to its end.
func (s *Streams) retiredLogs(response http.ResponseWriter, request *http.Request, id string) {
	environment, gone, ok := s.Reconciler.Retired(id)
	if !ok {
		http.Error(response, "This Server holds no such Replica.", http.StatusNotFound)
		return
	}
	if request.URL.Query().Get("environment") != environment {
		http.Error(response, "The Replica is not in the Environment the request names.", http.StatusForbidden)
		return
	}
	limited(s.logs, response, func() { s.serveLogsUntil(response, request, id, gone, false) })
}

// task serves tasks/{id}/logs: a follow ends once the task ended and its log was read to the end.
func (s *Streams) task(response http.ResponseWriter, request *http.Request, rest string) {
	id, stream, found := strings.Cut(rest, "/")
	if !found || stream != "logs" || !replicaID.MatchString(id) {
		http.NotFound(response, request)
		return
	}
	var environment string
	var done <-chan struct{}
	ok := false
	if s.Tasks != nil {
		environment, done, ok = s.Tasks.lookup(id)
	}
	if !ok {
		http.Error(response, "This Server holds no such task.", http.StatusNotFound)
		return
	}
	if request.URL.Query().Get("environment") != environment {
		http.Error(response, "The task is not in the Environment the request names.", http.StatusForbidden)
		return
	}
	limited(s.logs, response, func() { s.serveLogsUntil(response, request, id, done, true) })
}

// build serves builds/{id}/logs, as task does a task's: one log for the clone and the build, which run once.
func (s *Streams) build(response http.ResponseWriter, request *http.Request, rest string) {
	id, stream, found := strings.Cut(rest, "/")
	if !found || stream != "logs" || !buildID.MatchString(id) {
		http.NotFound(response, request)
		return
	}
	var environment string
	var done <-chan struct{}
	ok := false
	if s.Builds != nil {
		environment, done, ok = s.Builds.lookup(id)
	}
	if !ok {
		http.Error(response, "This Server holds no such build.", http.StatusNotFound)
		return
	}
	if request.URL.Query().Get("environment") != environment {
		http.Error(response, "The build is not in the Environment the request names.", http.StatusForbidden)
		return
	}
	limited(s.logs, response, func() { s.serveLogsUntil(response, request, id, done, true) })
}

// inEnvironment answers whether the request names the Replica's Environment, and refuses it otherwise.
func inEnvironment(response http.ResponseWriter, request *http.Request, replica v1.Replica) bool {
	if request.URL.Query().Get("environment") != replica.Environment {
		http.Error(response, "The Replica is not in the Environment the request names.", http.StatusForbidden)
		return false
	}
	return true
}

// runningPID is the process ID of the Replica's running container, and answers 409 when it is not running.
func (s *Streams) runningPID(response http.ResponseWriter, id string) (int, bool) {
	pid := s.Reconciler.PID(id)
	if pid <= 0 {
		http.Error(response, "The Replica is not running.", http.StatusConflict)
		return 0, false
	}
	return pid, true
}

// limited runs serve while the cap has room, and answers 429 otherwise.
func limited(slots chan struct{}, response http.ResponseWriter, serve func()) {
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
		serve()
	default:
		response.Header().Set("Retry-After", "1")
		http.Error(response, "This Server serves as many of these streams as it can.", http.StatusTooManyRequests)
	}
}

// serveLogsUntil serves a container's logs; a follow ends once until is closed and the log was read to its end. A task
// or a build runs once: it has no previous run.
func (s *Streams) serveLogsUntil(response http.ResponseWriter, request *http.Request, id string, until <-chan struct{},
	once bool) {
	query, err := logQuery(request)
	if err != nil {
		http.Error(response, err.Error(), http.StatusBadRequest)
		return
	}
	query.Until = until
	if once {
		query.Previous = false
	}
	response.Header().Set("Content-Type", "application/x-ndjson")
	response.Header().Set("Cache-Control", "no-store")
	flusher, _ := response.(http.Flusher)
	flush := func() {
		if flusher != nil {
			flusher.Flush()
		}
	}
	if err := s.Reconciler.Logs.Read(request.Context(), id, query, response, flush); err != nil &&
		request.Context().Err() == nil {
		slog.Warn("a log stream ended early", "replica", id, "error", err)
	}
}

// logQuery reads tail (all when absent), since (RFC 3339), previous and follow ("true" or "1").
func logQuery(request *http.Request) (LogQuery, error) {
	values := request.URL.Query()
	query := LogQuery{Tail: -1, Previous: flag(values.Get("previous")), Follow: flag(values.Get("follow"))}
	if tail := values.Get("tail"); tail != "" {
		n, err := strconv.Atoi(tail)
		if err != nil || n < 0 {
			return query, errors.New("tail is a number of lines")
		}
		query.Tail = n
	}
	if since := values.Get("since"); since != "" {
		at, err := time.Parse(time.RFC3339Nano, since)
		if err != nil {
			return query, errors.New("since is an RFC 3339 time")
		}
		query.Since = &at
	}
	return query, nil
}

func flag(value string) bool { return value == "true" || value == "1" }

var upgrader = websocket.Upgrader{HandshakeTimeout: 10 * time.Second,
	// The gateway's internal API is the only way here; browsers never reach agent:80.
	CheckOrigin: func(*http.Request) bool { return true }}

// serveExec runs one exec stream: the request as the first frame, then stdin, resizes and stdin's end from the
// caller, stdout and stderr from the process, and its exit as the last frame.
func (s *Streams) serveExec(response http.ResponseWriter, request *http.Request, replica v1.Replica) {
	conn, err := upgrader.Upgrade(response, request, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	session := &execSession{conn: conn}
	exec, err := session.request(replica)
	if err != nil {
		session.exit(v1.ExecExit{Code: -1, Error: text(err.Error())})
		return
	}
	ctx, cancel := context.WithCancel(request.Context())
	defer cancel()
	if exec.TimeoutSeconds != nil {
		ctx, cancel = context.WithTimeout(ctx, seconds(*exec.TimeoutSeconds))
		defer cancel()
	}
	session.exit(session.run(ctx, cancel, s.Reconciler.ExecRuntime(), replica.ID, exec))
}

type execSession struct {
	conn    *websocket.Conn
	writeMu sync.Mutex
}

func (e *execSession) request(replica v1.Replica) (v1.ExecRequest, error) {
	var exec v1.ExecRequest
	e.conn.SetReadLimit(maxExecRequest)
	_ = e.conn.SetReadDeadline(time.Now().Add(execRequestWait))
	kind, data, err := e.conn.ReadMessage()
	if err != nil || kind != websocket.TextMessage {
		return exec, errors.New("the exec stream must start with its request as a text frame")
	}
	_ = e.conn.SetReadDeadline(time.Time{})
	if err := v1.Decode(data, &exec); err != nil {
		return exec, fmt.Errorf("the exec request cannot be read: %w", err)
	}
	if exec.Environment != replica.Environment {
		return exec, errors.New("the Replica is not in the Environment the request names")
	}
	if len(exec.Command) == 0 {
		return exec, errors.New("the exec request names no command")
	}
	return exec, nil
}

func (e *execSession) frame(channel byte, data []byte) error {
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	return e.conn.WriteMessage(websocket.BinaryMessage, append([]byte{channel}, data...))
}

func (e *execSession) exit(exit v1.ExecExit) {
	data, err := v1.Encode(exit)
	if err == nil {
		_ = e.frame(v1.ExecExitFrame, data)
	}
	e.writeMu.Lock()
	defer e.writeMu.Unlock()
	_ = e.conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
		time.Now().Add(time.Second))
}

// channelWriter writes what the process prints as frames of one channel.
type channelWriter struct {
	session *execSession
	channel byte
}

func (w channelWriter) Write(p []byte) (int, error) {
	if err := w.session.frame(w.channel, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

// terminalType is the TERM of an exec with a terminal: what the dashboard's terminal, xterm.js, emulates.
const terminalType = "xterm-256color"

func (e *execSession) run(ctx context.Context, cancel context.CancelFunc, runtime Runtime, id string,
	exec v1.ExecRequest) v1.ExecExit {
	stdinReader, stdinWriter := io.Pipe()
	defer stdinWriter.Close()
	process := ExecProcess{Command: exec.Command, TTY: exec.TTY, Stdout: channelWriter{e, v1.ExecStdout}}
	if exec.TTY {
		process.Env = []initproc.Variable{{Name: "TERM", Value: terminalType}}
	} else {
		process.Stderr = channelWriter{e, v1.ExecStderr}
	}
	if exec.Stdin {
		process.Stdin = stdinReader
	}
	started, err := runtime.Exec(ctx, id, process)
	if err != nil {
		return v1.ExecExit{Code: -1, Error: text("The command could not run: " + err.Error())}
	}
	if exec.TTY && exec.Columns > 0 && exec.Rows > 0 {
		_ = started.Resize(ctx, exec.Columns, exec.Rows)
	}
	go e.readInput(ctx, cancel, started, stdinWriter)
	code, err := started.Wait(ctx)
	if err != nil {
		_ = started.Kill(context.WithoutCancel(ctx))
		message := "The command was ended: " + err.Error()
		if errors.Is(err, context.DeadlineExceeded) && exec.TimeoutSeconds != nil {
			message = fmt.Sprintf("The command did not finish within %d seconds.", *exec.TimeoutSeconds)
		}
		return v1.ExecExit{Code: -1, Error: &message}
	}
	return v1.ExecExit{Code: code, Signal: signalName(code), OOMKilled: started.OOMKilled()}
}

// readInput hands the caller's frames to the process until the caller goes away, which ends the process.
func (e *execSession) readInput(ctx context.Context, cancel context.CancelFunc, process Process, stdin *io.PipeWriter) {
	defer cancel()
	for {
		kind, data, err := e.conn.ReadMessage()
		if err != nil {
			return
		}
		if kind != websocket.BinaryMessage || len(data) == 0 {
			continue
		}
		switch data[0] {
		case v1.ExecStdin:
			if _, err := stdin.Write(data[1:]); err != nil {
				continue
			}
		case v1.ExecResizeCode:
			var resize v1.ExecResize
			if json.Unmarshal(data[1:], &resize) == nil && resize.Columns > 0 && resize.Rows > 0 {
				_ = process.Resize(ctx, resize.Columns, resize.Rows)
			}
		case v1.ExecCloseStdin:
			_ = stdin.Close()
			_ = process.CloseStdin(ctx)
		}
	}
}

func writeJSON(response http.ResponseWriter, value any) {
	data, err := v1.Encode(value)
	if err != nil {
		http.Error(response, err.Error(), http.StatusInternalServerError)
		return
	}
	response.Header().Set("Content-Type", "application/json")
	_, _ = response.Write(data)
}
