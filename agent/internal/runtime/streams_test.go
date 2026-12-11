package runtime

import (
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/fastploy/fastploy/agent/internal/initproc"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// streamsFor serves the streams of a reconciler running r-a, in prod, and r-stopped, whose state is STOP.
func streamsFor(t *testing.T, configure ...func(*Streams)) (*fakeRuntime, *Reconciler, *httptest.Server) {
	t.Helper()
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	stopped := testReplica("r-stopped")
	stopped.State = v1.ReplicaStop
	apply(t, r, "1", testReplica("r-a"), stopped)
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	streams := &Streams{Reconciler: r, Stats: StatsPaths{Cgroups: t.TempDir()}}
	for _, change := range configure {
		change(streams)
	}
	server := httptest.NewServer(streams)
	t.Cleanup(server.Close)
	return fake, r, server
}

func get(t *testing.T, url string) (int, string) {
	t.Helper()
	response, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	return response.StatusCode, string(body)
}

func TestTheContainersStreamIsTheStatus(t *testing.T) {
	_, _, server := streamsFor(t)
	code, body := get(t, server.URL+Prefix+"containers")
	var status v1.RuntimeContainers
	if err := v1.Decode([]byte(body), &status); code != 200 || err != nil {
		t.Fatalf("%d %v %s", code, err, body)
	}
	if !status.Healthy || len(status.Containers) != 2 || status.Containers[0].Phase != v1.PhaseRunning {
		t.Fatalf("%+v", status)
	}
	code, body = get(t, server.URL+Prefix+"stats")
	var stats v1.RuntimeStats
	if err := v1.Decode([]byte(body), &stats); code != 200 || err != nil {
		t.Fatalf("%d %v %s", code, err, body)
	}
}

func TestLogsNeedTheReplicasEnvironment(t *testing.T) {
	_, r, server := streamsFor(t)
	writeRun(t, r.Logs, "r-a", time.Now(), "hello", "world")
	code, body := get(t, server.URL+Prefix+"containers/r-a/logs?environment=prod&tail=1")
	if code != 200 || !strings.Contains(body, `"log":"world"`) || strings.Contains(body, "hello") {
		t.Fatalf("%d %s", code, body)
	}
	if code, _ := get(t, server.URL+Prefix+"containers/r-a/logs?environment=staging"); code != http.StatusForbidden {
		t.Fatalf("another Environment: %d", code)
	}
	if code, _ := get(t, server.URL+Prefix+"containers/r-zz/logs?environment=prod"); code != http.StatusNotFound {
		t.Fatalf("an unknown Replica: %d", code)
	}
	if code, _ := get(t, server.URL+Prefix+"containers/r-a/logs?environment=prod&tail=x"); code != http.StatusBadRequest {
		t.Fatalf("a bad tail: %d", code)
	}
}

func TestAReplicaThatLeftTheDocumentKeepsItsLastLinesReadable(t *testing.T) {
	fake, r, server := streamsFor(t)
	writeRun(t, r.Logs, "r-a", time.Now(), "serving", "shutting down")
	stopped := testReplica("r-stopped")
	stopped.State = v1.ReplicaStop
	apply(t, r, "2", stopped)
	eventually(t, "its container is gone", func() bool { _, ok := fake.container("r-a"); return !ok })
	code, body := get(t, server.URL+Prefix+"containers/r-a/logs?environment=prod&follow=true")
	if code != 200 || !strings.Contains(body, `"log":"shutting down"`) {
		t.Fatalf("%d %s", code, body)
	}
	if code, _ := get(t, server.URL+Prefix+"containers/r-a/logs?environment=staging"); code != http.StatusForbidden {
		t.Fatalf("another Environment: %d", code)
	}
	if code, _ := get(t, server.URL+Prefix+"containers/r-a/exec"); code != http.StatusNotFound {
		t.Fatalf("a terminal: %d", code)
	}
}

func dialExec(t *testing.T, server *httptest.Server, request string) *websocket.Conn {
	t.Helper()
	url := "ws" + strings.TrimPrefix(server.URL, "http") + Prefix + "containers/r-a/exec"
	conn, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if err := conn.WriteMessage(websocket.TextMessage, []byte(request)); err != nil {
		t.Fatal(err)
	}
	return conn
}

// frames reads frames until the exit frame and answers the output of each channel and the exit.
func frames(t *testing.T, conn *websocket.Conn) (map[byte]string, v1.ExecExit) {
	t.Helper()
	out := map[byte]string{}
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("no exit frame: %v (got %v)", err, out)
		}
		if data[0] == v1.ExecExitFrame {
			var exit v1.ExecExit
			if err := v1.Decode(data[1:], &exit); err != nil {
				t.Fatal(err)
			}
			return out, exit
		}
		out[data[0]] += string(data[1:])
	}
}

func TestExecCarriesStdinStdoutStderrResizeAndTheExit(t *testing.T) {
	fake, _, server := streamsFor(t)
	process := &fakeProcess{code: 3, done: make(chan struct{}), resized: make(chan [2]int, 4),
		closed: make(chan struct{})}
	fake.exec = func(id string, exec ExecProcess) (Process, error) {
		if id != "r-a" || strings.Join(exec.Command, " ") != "sh -c cat" || exec.TTY || exec.Stdin == nil {
			t.Errorf("exec %s %+v", id, exec)
		}
		go func() {
			input, _ := io.ReadAll(exec.Stdin)
			_, _ = exec.Stdout.Write([]byte("out:" + string(input)))
			_, _ = exec.Stderr.Write([]byte("err"))
			close(process.done)
		}()
		return process, nil
	}
	conn := dialExec(t, server, `{"environment":"prod","command":["sh","-c","cat"],"tty":false,"stdin":true,`+
		`"columns":0,"rows":0,"timeoutSeconds":null}`)
	_ = conn.WriteMessage(websocket.BinaryMessage, append([]byte{v1.ExecStdin}, "ping"...))
	_ = conn.WriteMessage(websocket.BinaryMessage, append([]byte{v1.ExecResizeCode}, `{"columns":80,"rows":24}`...))
	_ = conn.WriteMessage(websocket.BinaryMessage, []byte{v1.ExecCloseStdin})
	out, exit := frames(t, conn)
	if out[v1.ExecStdout] != "out:ping" || out[v1.ExecStderr] != "err" || exit.Code != 3 || exit.Error != nil {
		t.Fatalf("out %v exit %+v", out, exit)
	}
	if size := <-process.resized; size != [2]int{80, 24} {
		t.Fatalf("resized to %v", size)
	}
}

func TestExecRefusesAnotherEnvironmentAndEndsOnItsTimeout(t *testing.T) {
	fake, _, server := streamsFor(t)
	conn := dialExec(t, server, `{"environment":"staging","command":["sh"],"tty":true,"stdin":true,`+
		`"columns":80,"rows":24,"timeoutSeconds":null}`)
	if _, exit := frames(t, conn); exit.Error == nil || !strings.Contains(*exit.Error, "not in the Environment") {
		t.Fatalf("%+v", exit)
	}
	fake.exec = func(string, ExecProcess) (Process, error) {
		return &fakeProcess{done: make(chan struct{}), resized: make(chan [2]int, 1)}, nil
	}
	conn = dialExec(t, server, `{"environment":"prod","command":["sleep","60"],"tty":false,"stdin":false,`+
		`"columns":0,"rows":0,"timeoutSeconds":1}`)
	if _, exit := frames(t, conn); exit.Error == nil || *exit.Error != "The command did not finish within 1 seconds." {
		t.Fatalf("%+v", exit)
	}
}

func TestATerminalSaysWhichTerminalItIsAndAPlainCommandDoesNot(t *testing.T) {
	fake, _, server := streamsFor(t)
	done := make(chan struct{})
	close(done)
	env := make(chan []initproc.Variable, 1)
	fake.exec = func(_ string, exec ExecProcess) (Process, error) {
		env <- exec.Env
		return &fakeProcess{done: done, resized: make(chan [2]int, 1)}, nil
	}
	for tty, want := range map[string]bool{"true": true, "false": false} {
		conn := dialExec(t, server, `{"environment":"prod","command":["sh"],"tty":`+tty+`,"stdin":true,`+
			`"columns":80,"rows":24,"timeoutSeconds":null}`)
		frames(t, conn)
		if got := slices.Contains(<-env, initproc.Variable{Name: "TERM", Value: "xterm-256color"}); got != want {
			t.Errorf("tty %s: TERM set is %t", tty, got)
		}
	}
}

func TestExecExitSaysTheSignalAndAKillForMemory(t *testing.T) {
	fake, _, server := streamsFor(t)
	done := make(chan struct{})
	close(done)
	fake.exec = func(string, ExecProcess) (Process, error) {
		return &fakeProcess{code: 137, oom: true, done: done, resized: make(chan [2]int, 1)}, nil
	}
	conn := dialExec(t, server, `{"environment":"prod","command":["eat-memory"],"tty":false,"stdin":false,`+
		`"columns":0,"rows":0,"timeoutSeconds":null}`)
	_, exit := frames(t, conn)
	if exit.Code != 137 || exit.Signal == nil || *exit.Signal != "SIGKILL" || !exit.OOMKilled || exit.Error != nil {
		t.Fatalf("%+v", exit)
	}
}
