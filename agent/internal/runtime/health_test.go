package runtime

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// loopbackChecks dial the test's own loopback instead of a container's network namespace.
func loopbackChecks(port int, listening []int) Checks {
	return Checks{
		Dial: func(ctx context.Context, _ int, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", fmt.Sprintf("127.0.0.1:%d", port))
		},
		Ports: func(int) []int { return listening },
	}
}

func serverPort(t *testing.T, server *httptest.Server) int {
	t.Helper()
	_, port, _ := net.SplitHostPort(strings.TrimPrefix(server.URL, "http://"))
	var n int
	_, _ = fmt.Sscan(port, &n)
	return n
}

func TestHTTPChecksPassOn2xxAnd3xxAndSayWhatFailed(t *testing.T) {
	var status atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/healthz" || request.Header.Get("User-Agent") != "Fastploy-Check/1" {
			http.NotFound(response, request)
			return
		}
		response.WriteHeader(int(status.Load()))
		_, _ = response.Write([]byte(strings.Repeat("database down ", 100)))
	}))
	defer server.Close()
	checks := loopbackChecks(serverPort(t, server), nil)
	run := checks.For("r-a", 1, v1.Probe{HTTP: &v1.HTTPProbe{Port: 8080, Path: "/healthz"}})
	for _, code := range []int32{200, 204, 302} {
		status.Store(code)
		if err := run(context.Background()); err != nil {
			t.Fatalf("%d: %v", code, err)
		}
	}
	status.Store(503)
	err := run(context.Background())
	if err == nil || !strings.HasPrefix(err.Error(), "GET /healthz on port 8080 answered 503: database down") ||
		len(err.Error()) > 600 {
		t.Fatalf("%v", err)
	}
}

func TestHTTPSChecksSendTheirHeadersAndTrustAnyCertificate(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Host != "app.example.com" || request.Header.Get("X-Check") != "fastploy" {
			response.WriteHeader(http.StatusForbidden)
		}
	}))
	defer server.Close()
	_, port, _ := net.SplitHostPort(strings.TrimPrefix(server.URL, "https://"))
	var n int
	_, _ = fmt.Sscan(port, &n)
	headers := []v1.HTTPHeader{{Name: "Host", Value: "app.example.com"}, {Name: "X-Check", Value: "fastploy"}}
	run := loopbackChecks(n, nil).For("r-a", 1,
		v1.Probe{HTTP: &v1.HTTPProbe{Port: 8443, Path: "/", HTTPS: true, Headers: headers}})
	if err := run(context.Background()); err != nil {
		t.Fatal(err)
	}
	run = loopbackChecks(n, nil).For("r-a", 1, v1.Probe{HTTP: &v1.HTTPProbe{Port: 8443, Path: "/", HTTPS: true}})
	if err := run(context.Background()); err == nil || !strings.Contains(err.Error(), "answered 403") {
		t.Fatalf("%v", err)
	}
}

func TestADialFailureNamesThePortsTheContainerListensOn(t *testing.T) {
	listener, _ := net.Listen("tcp", "127.0.0.1:0")
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	run := loopbackChecks(port, []int{3000, 9090}).For("r-a", 1, v1.Probe{TCP: &v1.TCPProbe{Port: 8080}})
	err := run(context.Background())
	if err == nil || !strings.Contains(err.Error(), "nothing answers on port 8080") ||
		!strings.HasSuffix(err.Error(), "the container listens on 3000, 9090") {
		t.Fatalf("%v", err)
	}
	run = loopbackChecks(port, nil).For("r-a", 1, v1.Probe{HTTP: &v1.HTTPProbe{Port: 80, Path: "/"}})
	if err := run(context.Background()); err == nil || !strings.HasSuffix(err.Error(), "listens on no TCP port") {
		t.Fatalf("%v", err)
	}
}

func TestCommandChecksRunInTheContainer(t *testing.T) {
	fake := newFakeRuntime()
	fake.adopt("r-a", map[string]string{}, TaskRunning)
	fake.exec = func(_ string, process ExecProcess) (Process, error) {
		_, _ = process.Stdout.Write([]byte("NOAUTH Authentication required. " + strings.Repeat("!", 1000)))
		done := make(chan struct{})
		close(done)
		code := 0
		if process.Command[1] != "ping" {
			code = 1
		}
		return &fakeProcess{code: code, done: done}, nil
	}
	checks := Checks{Runtime: fake}
	if err := checks.For("r-a", 1, v1.Probe{Command: &[]string{"redis-cli", "ping"}})(context.Background()); err != nil {
		t.Fatal(err)
	}
	err := checks.For("r-a", 1, v1.Probe{Command: &[]string{"redis-cli", "info"}})(context.Background())
	if err == nil || !strings.HasPrefix(err.Error(), "redis-cli exited with code 1: NOAUTH") ||
		len(err.Error()) > 600 {
		t.Fatalf("%v", err)
	}
}

func TestStartupWaitsForItsThresholds(t *testing.T) {
	probe := v1.Probe{PeriodSeconds: 1, TimeoutSeconds: 1, FailureThreshold: 3, SuccessThreshold: 1}
	var calls atomic.Int32
	failing := func(context.Context) error { calls.Add(1); return errors.New("refused") }
	// With a 1-second period three failures take two seconds; the test runs the loop with a period of 0 instead.
	probe.PeriodSeconds = 0
	var reported []string
	report := func(err error) { reported = append(reported, err.Error()) }
	if err := awaitStartup(context.Background(), probe, failing, report); err == nil || calls.Load() != 3 {
		t.Fatalf("err %v after %d calls", err, calls.Load())
	}
	// Every failure before the last is reported while it starts; the last ends the startup.
	if !slices.Equal(reported, []string{"refused", "refused"}) {
		t.Fatalf("reported %q", reported)
	}
	calls.Store(0)
	flaky := func(context.Context) error {
		if calls.Add(1) < 3 {
			return errors.New("not yet")
		}
		return nil
	}
	if err := awaitStartup(context.Background(), probe, flaky, report); err != nil || calls.Load() != 3 {
		t.Fatalf("err %v after %d calls", err, calls.Load())
	}
	slow := v1.Probe{TimeoutSeconds: 1, FailureThreshold: 1, SuccessThreshold: 1}
	hang := func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }
	started := time.Now()
	if err := awaitStartup(context.Background(), slow, hang, report); err == nil ||
		!strings.HasPrefix(err.Error(), "no answer within 1s") || time.Since(started) > 3*time.Second {
		t.Fatalf("%v", err)
	}
}

func TestAStartingContainerIsReadyAsSoonAsItAnswers(t *testing.T) {
	probe := v1.Probe{PeriodSeconds: 3600, TimeoutSeconds: 1, FailureThreshold: 1, SuccessThreshold: 1}
	var calls atomic.Int32
	run := func(context.Context) error {
		if calls.Add(1) < 3 {
			return errors.New("starting")
		}
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	var changes []string
	watchReadiness(ctx, probe, run, false, func(ready bool, err error) {
		changes = append(changes, fmt.Sprint(ready, " ", err))
		if ready {
			cancel()
		}
	})
	if got := strings.Join(changes, ","); got != "false starting,true <nil>" {
		t.Fatalf("changes %s", got)
	}

	calls.Store(0)
	probe.FailureThreshold = 2
	if err := awaitStartup(context.Background(), probe, run, func(error) {}); err != nil || calls.Load() != 3 {
		t.Fatalf("err %v after %d calls", err, calls.Load())
	}
}

func TestReadinessReportsEachChange(t *testing.T) {
	probe := v1.Probe{PeriodSeconds: 0, TimeoutSeconds: 1, FailureThreshold: 2, SuccessThreshold: 2}
	results := []error{nil, nil, errors.New("down"), nil, errors.New("down"), errors.New("down"), nil, nil}
	var i atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	run := func(context.Context) error {
		n := int(i.Add(1)) - 1
		if n >= len(results) {
			cancel()
			return nil
		}
		return results[n]
	}
	var changes []string
	watchReadiness(ctx, probe, run, false, func(ready bool, err error) {
		changes = append(changes, fmt.Sprint(ready, err))
	})
	if got := strings.Join(changes, ","); got != "true <nil>,false down,true <nil>" {
		t.Fatalf("changes %s", got)
	}
}

// An App that opens a port after its first failures, as one that runs its migrations first, is reported again with
// what the check says now; the same failure again is not.
func TestReadinessReportsANewReasonWhileNotReady(t *testing.T) {
	probe := v1.Probe{PeriodSeconds: 0, TimeoutSeconds: 1, FailureThreshold: 2, SuccessThreshold: 1}
	none, other := errors.New("listens on no TCP port"), errors.New("listens on 8080")
	results := []error{none, none, none, other, other, nil}
	var i atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	run := func(context.Context) error {
		n := int(i.Add(1)) - 1
		if n >= len(results) {
			cancel()
			return nil
		}
		return results[n]
	}
	var changes []string
	watchReadiness(ctx, probe, run, false, func(ready bool, err error) {
		changes = append(changes, fmt.Sprint(ready, " ", err))
	})
	want := "false listens on no TCP port,false listens on 8080,true <nil>"
	if got := strings.Join(changes, ","); got != want {
		t.Fatalf("changes %s", got)
	}
}

func TestListeningPortsReadTheProcTable(t *testing.T) {
	table := `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1 0 100 0 0 10 0
   1: 0100007F:0CEA 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1 0 100 0 0 10 0
   2: 0100007F:1F90 0100007F:D431 01 00000000:00000000 00:00000000 00000000     0        0 3 1 0 100 0 0 10 0
`
	got := parseListening(bufio.NewScanner(strings.NewReader(table)))
	if fmt.Sprint(got) != "[8080 3306]" {
		t.Fatalf("%v", got)
	}
}

// An exec's stdout and stderr are copied into one limitedBuffer by two goroutines, with io.Copy: the buffer must keep
// both streams' bytes, up to its limit, however they interleave.
func TestLimitedBufferTakesTwoCopiersAtOnce(t *testing.T) {
	output := &limitedBuffer{limit: 64}
	var copiers sync.WaitGroup
	copiers.Go(func() { _, _ = io.Copy(output, fifo("from exec\n")) })
	copiers.Go(func() { _, _ = io.Copy(output, fifo("")) })
	copiers.Wait()
	if got := output.String(); got != "from exec\n" {
		t.Fatalf("the buffer holds %q", got)
	}
	_, _ = io.Copy(output, fifo(strings.Repeat("x", 1024)))
	if got := len(output.String()); got != 64 {
		t.Fatalf("the buffer holds %d bytes past its limit of 64", got)
	}
}

// fifo reads like containerd's FIFOs: a plain io.Reader, without strings.Reader's WriteTo.
func fifo(content string) io.Reader { return struct{ io.Reader }{strings.NewReader(content)} }
