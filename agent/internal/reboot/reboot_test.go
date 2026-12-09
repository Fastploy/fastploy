package reboot

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/kernel"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const rebootID = "0a1b2c3d-0010-4000-8000-000000000010"

// server is a Server the tests restart: its boot and kernel, and what was asked of it, in order.
type server struct {
	mu       sync.Mutex
	boot     string
	kernel   string
	calls    []string
	prepare  error
	reboot   error
	restarts func()
}

func (s *server) record(call string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, call)
}

func (s *server) asked() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.calls)
}

func (s *server) host() Host {
	return Host{
		BootID: func() (string, error) { return s.boot, nil },
		Kernel: func() (string, error) { return s.kernel, nil },
		PrepareBoot: func(_ context.Context, kernel, fallback string) error {
			s.record("prepare " + kernel + " " + fallback)
			return s.prepare
		},
		Reboot: func(context.Context) error {
			s.record("reboot")
			if s.restarts != nil {
				s.restarts()
			}
			return s.reboot
		},
	}
}

func rebootItem(kernel, fallback *string) v1.Work {
	payload, _ := json.Marshal(v1.Reboot{Kernel: kernel, FallbackKernel: fallback})
	return v1.Work{ID: rebootID, Kind: v1.KindReboot, Payload: payload, Deadline: time.Now().Add(time.Hour)}
}

func text(value string) *string { return &value }

// instantly fires every wait at once, except the wait for the shutdown, which never ends.
func instantly(wait time.Duration) <-chan time.Time {
	if wait == shutdownWait {
		return nil
	}
	fired := make(chan time.Time, 1)
	fired <- time.Time{}
	return fired
}

// rebooter runs on s, journalling what it is told to in restarting.
func rebooter(s *server, restarting *[]string) *Rebooter {
	return &Rebooter{
		Host: s.host(),
		Restarting: func(id, boot string) error {
			s.record("restarting " + boot)
			*restarting = append(*restarting, id)
			return nil
		},
		Acknowledged: func(string) bool { return true },
		After:        instantly,
	}
}

func execute(t *testing.T, r *Rebooter, item v1.Work, ctx context.Context) work.Outcome {
	t.Helper()
	payload, err := item.DecodePayload()
	if err != nil {
		t.Fatal(err)
	}
	return r.Execute(ctx, item, payload)
}

// stopped is a context the shutdown already ended, as it ends the Agent's once systemd stops it.
func stopped() context.Context {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	return ctx
}

func TestARestartBootsTheNamedKernelOnceAfterItIsJournalled(t *testing.T) {
	s := &server{boot: "boot-1"}
	var restarting []string
	r := rebooter(s, &restarting)
	ctx, cancel := context.WithCancel(context.Background())
	s.restarts = cancel
	outcome := execute(t, r, rebootItem(text("7.0.0-45-generic"), text("7.0.0-44-generic")), ctx)
	if outcome.State != v1.ResultRestarting {
		t.Fatalf("outcome %+v", outcome)
	}
	want := []string{"prepare 7.0.0-45-generic 7.0.0-44-generic", "restarting boot-1", "reboot"}
	if !slices.Equal(s.asked(), want) || !slices.Equal(restarting, []string{rebootID}) {
		t.Fatalf("asked %v, journalled %v", s.asked(), restarting)
	}
}

func TestARestartWithoutAFallbackKeepsTheNamedKernelAndOneWithoutAKernelKeepsTheDefault(t *testing.T) {
	for name, test := range map[string]struct {
		item v1.Work
		want []string
	}{
		"no fallback": {rebootItem(text("7.0.0-44-generic"), nil),
			[]string{"prepare 7.0.0-44-generic 7.0.0-44-generic", "restarting boot-1", "reboot"}},
		"no kernel": {rebootItem(nil, nil), []string{"restarting boot-1", "reboot"}},
	} {
		s := &server{boot: "boot-1"}
		var restarting []string
		ctx, cancel := context.WithCancel(context.Background())
		s.restarts = cancel
		if outcome := execute(t, rebooter(s, &restarting), test.item, ctx); outcome.State != v1.ResultRestarting ||
			!slices.Equal(s.asked(), test.want) {
			t.Errorf("%s: %+v after %v", name, outcome, s.asked())
		}
	}
}

func TestAServerWithoutGRUBRestartsIntoItsDefaultKernel(t *testing.T) {
	s := &server{boot: "boot-1", prepare: fmt.Errorf("reading the boot menu: %w", kernel.ErrNoGRUB)}
	var restarting []string
	ctx, cancel := context.WithCancel(context.Background())
	s.restarts = cancel
	outcome := execute(t, rebooter(s, &restarting), rebootItem(text("7.0.0-45-generic"), nil), ctx)
	if outcome.State != v1.ResultRestarting || !slices.Contains(s.asked(), "reboot") {
		t.Fatalf("%+v after %v", outcome, s.asked())
	}
}

func TestARestartThatCannotStartFailsWithTheReason(t *testing.T) {
	for name, test := range map[string]struct {
		server *server
		error  string
		asked  []string
	}{
		"the kernel": {&server{boot: "boot-1", prepare: errors.New("update-grub failed")},
			"The Server was not restarted: the kernel it boots could not be chosen: update-grub failed",
			[]string{"prepare 7.0.0-45-generic 7.0.0-44-generic"}},
		"systemd": {&server{boot: "boot-1", reboot: errors.New("Access denied")},
			"The Server could not be restarted: Access denied",
			[]string{"prepare 7.0.0-45-generic 7.0.0-44-generic", "restarting boot-1", "reboot"}},
	} {
		var restarting []string
		outcome := execute(t, rebooter(test.server, &restarting),
			rebootItem(text("7.0.0-45-generic"), text("7.0.0-44-generic")), context.Background())
		if outcome.State != v1.ResultFailed || outcome.Error != test.error || !slices.Equal(test.server.asked(), test.asked) {
			t.Errorf("%s: %+v after %v", name, outcome, test.server.asked())
		}
	}
}

func TestAServerThatDoesNotStopTheAgentAfterTheRestartWasAskedFails(t *testing.T) {
	s := &server{boot: "boot-1"}
	var restarting []string
	r := rebooter(s, &restarting)
	var waits []time.Duration
	r.After = func(wait time.Duration) <-chan time.Time {
		waits = append(waits, wait)
		fired := make(chan time.Time, 1)
		fired <- time.Time{}
		return fired
	}
	outcome := execute(t, r, rebootItem(nil, nil), context.Background())
	if outcome.State != v1.ResultFailed || outcome.Error != "The Server did not restart within 10 minutes of being asked to." ||
		!slices.Equal(waits, []time.Duration{shutdownWait}) {
		t.Fatalf("%+v after waiting %v", outcome, waits)
	}
}

func TestTheRestartWaitsAMinuteAtMostForTheControlPlaneToHearIt(t *testing.T) {
	s := &server{boot: "boot-1"}
	var restarting []string
	r := rebooter(s, &restarting)
	asked := 0
	r.Acknowledged = func(string) bool {
		asked++
		return asked == 3
	}
	r.After = func(time.Duration) <-chan time.Time { return nil }
	if outcome := execute(t, r, rebootItem(nil, nil), stopped()); outcome.State != v1.ResultRestarting {
		t.Fatalf("outcome %+v", outcome)
	}
	// Stopped before it was told, the Agent never asked for the restart: the next Agent reports it did not happen.
	if asked != 1 || slices.Contains(s.asked(), "reboot") {
		t.Fatalf("asked %d times, then %v", asked, s.asked())
	}

	r.After = instantly
	asked = 0
	ctx, cancel := context.WithCancel(context.Background())
	s.restarts = cancel
	execute(t, r, rebootItem(nil, nil), ctx)
	if asked != 3 {
		t.Fatalf("asked %d times before restarting", asked)
	}
	r.Acknowledged = func(string) bool { asked++; return false }
	asked = 0
	ctx, cancel = context.WithCancel(context.Background())
	s.restarts = cancel
	execute(t, r, rebootItem(nil, nil), ctx)
	if asked != int(toldWait/toldEvery) || s.asked()[len(s.asked())-1] != "reboot" {
		t.Fatalf("asked %d times, then %v", asked, s.asked())
	}
}

func TestTheAgentAfterTheBootSaysHowTheRestartEnded(t *testing.T) {
	// The kernel it booted goes with every end after a boot, so the control plane knows one that did not boot.
	booted := v1.RebootResult{Kernel: "7.0.0-45-generic"}
	entry := func(kernel *string, boot string) work.Entry {
		return work.Entry{Work: rebootItem(kernel, text("7.0.0-44-generic")), State: v1.ResultRestarting, Boot: boot}
	}
	for name, test := range map[string]struct {
		entry  work.Entry
		state  string
		output string
		error  string
		booted any
	}{
		"on the named kernel": {entry(text("7.0.0-45-generic"), "boot-1"), v1.ResultSucceeded,
			"The Server restarted on kernel 7.0.0-45-generic.", "", booted},
		"on its default kernel": {entry(nil, "boot-1"), v1.ResultSucceeded,
			"The Server restarted on kernel 7.0.0-45-generic.", "", booted},
		"on another kernel": {entry(text("7.0.0-46-generic"), "boot-1"), v1.ResultFailed, "",
			"The Server restarted on kernel 7.0.0-45-generic, not on kernel 7.0.0-46-generic, which it was to boot.",
			booted},
		"in the same boot": {entry(nil, "boot-2"), v1.ResultFailed, "",
			"The Server did not restart: its Agent started again in the same boot.", nil},
	} {
		r := &Rebooter{Host: (&server{boot: "boot-2", kernel: "7.0.0-45-generic"}).host()}
		outcome := r.Restarted(test.entry)
		if outcome.State != test.state || outcome.Output != test.output || outcome.Error != test.error ||
			outcome.Data != test.booted {
			t.Errorf("%s: %+v", name, outcome)
		}
	}
}

// controlPlane takes every result and tells each on results.
type controlPlane struct {
	mu      sync.Mutex
	taken   []v1.Result
	results chan v1.Result
}

func (c *controlPlane) PendingWork(context.Context) ([]v1.Work, error) { return nil, nil }

func (c *controlPlane) SendResult(_ context.Context, result v1.Result) error {
	c.mu.Lock()
	c.taken = append(c.taken, result)
	c.mu.Unlock()
	c.results <- result
	return nil
}

func (c *controlPlane) states() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var states []string
	for _, result := range c.taken {
		states = append(states, result.State)
	}
	return states
}

// agent runs an Agent's work runner with a Rebooter on s over the journal in directory until the Server restarts or
// the test ends; down closes once it stopped.
func agent(t *testing.T, directory string, s *server) (runner *work.Runner, plane *controlPlane, down <-chan struct{}) {
	t.Helper()
	journal, err := work.OpenJournal(directory)
	if err != nil {
		t.Fatal(err)
	}
	plane = &controlPlane{results: make(chan v1.Result, 16)}
	r := &Rebooter{Host: s.host(), After: func(wait time.Duration) <-chan time.Time {
		if wait == shutdownWait {
			return nil
		}
		return time.After(wait / 6)
	}}
	runner = work.NewRunner(work.Config{Journal: journal, ControlPlane: plane, RetryAfter: time.Millisecond,
		Executors: map[v1.Kind]work.Executor{v1.KindReboot: r.Execute}, Restarted: r.Restarted})
	r.Restarting, r.Acknowledged = runner.Restarting, runner.Acknowledged
	ctx, cancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.restarts = cancel
	s.mu.Unlock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := runner.Run(ctx); !errors.Is(err, context.Canceled) {
			t.Errorf("the runner stopped with %v", err)
		}
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return runner, plane, done
}

// until returns the first result in state the control plane takes.
func until(t *testing.T, plane *controlPlane, state string) v1.Result {
	t.Helper()
	timeout := time.After(30 * time.Second)
	for {
		select {
		case result := <-plane.results:
			if result.State == state {
				return result
			}
		case <-timeout:
			t.Fatalf("no %s result after %v", state, plane.states())
		}
	}
}

// The control plane hears RESTARTING before the Server restarts, then the end of the restart from the Agent that
// starts after the boot, and an item delivered again never restarts the Server twice.
func TestARestartIsReportedOnceByTheAgentThatStartsAfterTheBoot(t *testing.T) {
	directory := t.TempDir()
	s := &server{boot: "boot-1", kernel: "7.0.0-44-generic"}
	item := rebootItem(text("7.0.0-45-generic"), text("7.0.0-44-generic"))
	before, plane, down := agent(t, directory, s)
	if _, _, err := before.Accept(item); err != nil {
		t.Fatal(err)
	}
	until(t, plane, v1.ResultRestarting)
	<-down
	if asked := strings.Join(s.asked(), ", "); asked != "prepare 7.0.0-45-generic 7.0.0-44-generic, reboot" {
		t.Fatalf("asked %s", asked)
	}

	s.mu.Lock()
	s.boot, s.kernel, s.calls = "boot-2", "7.0.0-45-generic", nil
	s.mu.Unlock()
	after, plane, _ := agent(t, directory, s)
	result := until(t, plane, v1.ResultSucceeded)
	if result.Output == nil || *result.Output != "The Server restarted on kernel 7.0.0-45-generic." {
		t.Fatalf("after the boot %+v", result)
	}
	answer, created, err := after.Accept(item)
	if err != nil || created || answer.State != v1.ResultSucceeded || len(s.asked()) != 0 {
		t.Fatalf("delivered again: %+v %v %v, asked %v", answer, created, err, s.asked())
	}
	if states := plane.states(); !slices.Equal(states, []string{v1.ResultSucceeded}) {
		t.Fatalf("after the boot the control plane took %v", states)
	}
}

func TestAnAgentThatStartsAgainInTheSameBootReportsThatTheServerDidNotRestart(t *testing.T) {
	directory := t.TempDir()
	s := &server{boot: "boot-1", kernel: "7.0.0-44-generic"}
	before, plane, down := agent(t, directory, s)
	if _, _, err := before.Accept(rebootItem(nil, nil)); err != nil {
		t.Fatal(err)
	}
	until(t, plane, v1.ResultRestarting)
	<-down

	_, plane, _ = agent(t, directory, s)
	if result := until(t, plane, v1.ResultFailed); result.Error == nil ||
		*result.Error != "The Server did not restart: its Agent started again in the same boot." {
		t.Fatalf("after the Agent restarted %+v", result)
	}
}
