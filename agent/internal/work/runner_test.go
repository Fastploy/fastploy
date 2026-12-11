package work

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// fakeControlPlane records every result it is sent, and refuses the first `failures` of them.
type fakeControlPlane struct {
	mu       sync.Mutex
	results  []v1.Result
	failures int
	unknown  bool
	pending  []v1.Work
	pulls    atomic.Int32
	// failFor answers the results of these items with this error, every time.
	failFor map[string]error
	// tries counts the results sent for each item, answered or not.
	tries map[string]int
}

func (f *fakeControlPlane) PendingWork(context.Context) ([]v1.Work, error) {
	f.pulls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.pending, nil
}

func (f *fakeControlPlane) SendResult(_ context.Context, result v1.Result) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.tries == nil {
		f.tries = map[string]int{}
	}
	f.tries[result.WorkID]++
	if err := f.failFor[result.WorkID]; err != nil {
		return err
	}
	if f.failures > 0 {
		f.failures--
		return errors.New("the control plane is down")
	}
	f.results = append(f.results, result)
	if f.unknown {
		return ErrUnknownWork
	}
	return nil
}

func (f *fakeControlPlane) received() []v1.Result {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]v1.Result(nil), f.results...)
}

// lastState is the state of the last result the control plane accepted for id.
func (f *fakeControlPlane) lastState(id string) string {
	state := ""
	for _, result := range f.received() {
		if result.WorkID == id {
			state = result.State
		}
	}
	return state
}

// eventuallyWithin is how long eventually waits for its condition before the test fails. The condition ends the wait
// as soon as it holds; the deadline only stops a test that would otherwise hang, so it is far above what a loaded
// runner under -race takes (a 2 s deadline failed TestAKindsResultDataIsSent in CI on 2026-12-04).
const eventuallyWithin = 30 * time.Second

// eventually waits until check holds, and fails the test if it never does.
func eventually(t *testing.T, what string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(eventuallyWithin)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatalf("%s: not within %s", what, eventuallyWithin)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func item(id string, kind v1.Kind, payload string) v1.Work {
	work := v1.Work{ID: id, Kind: kind, Payload: json.RawMessage(payload), Deadline: time.Now().Add(time.Hour)}
	if kind.Document() {
		revision := "r1"
		work.Revision = &revision
	}
	return work
}

const (
	reportID  = "0a1b2c3d-0014-4000-8000-000000000014"
	desiredID = "0a1b2c3d-0011-4000-8000-000000000011"
	keyID     = "0a1b2c3d-0012-4000-8000-000000000012"
)

var (
	reportItem  = func() v1.Work { return item(reportID, v1.KindSecurityReport, `{}`) }
	desiredItem = func() v1.Work {
		return item(desiredID, v1.KindSecurityDesired,
			`{"lockdown":"STANDARD","trustedInterfaces":[],"rules":[],"automaticUpdates":null,"blocking":null}`)
	}
)

// counting is an executor that counts its runs and succeeds, or, with crash set, stops the Agent while it runs, as a
// crash would: the runner's goroutine ends before the outcome is journalled.
type counting struct {
	runs  atomic.Int32
	crash bool
}

func (c *counting) run(context.Context, v1.Work, any) Outcome {
	c.runs.Add(1)
	if c.crash {
		runtime.Goexit()
	}
	return Outcome{State: v1.ResultSucceeded, Output: "done"}
}

type harness struct {
	t         *testing.T
	directory string
	plane     *fakeControlPlane
	runner    *Runner
	stop      context.CancelFunc
	done      chan error
}

func start(t *testing.T, directory string, plane *fakeControlPlane, executors map[v1.Kind]Executor) *harness {
	t.Helper()
	return startWith(t, directory, plane, Config{Executors: executors})
}

func startWith(t *testing.T, directory string, plane *fakeControlPlane, config Config) *harness {
	t.Helper()
	journal, err := OpenJournal(directory)
	if err != nil {
		t.Fatal(err)
	}
	config.Journal, config.ControlPlane, config.RetryAfter = journal, plane, 10*time.Millisecond
	runner := NewRunner(config)
	ctx, stop := context.WithCancel(context.Background())
	h := &harness{t: t, directory: directory, plane: plane, runner: runner, stop: stop, done: make(chan error, 1)}
	go func() {
		var err error
		defer func() { h.done <- err }()
		err = runner.Run(ctx)
	}()
	t.Cleanup(h.halt)
	return h
}

// halt stops the runner as a process exit would, leaving the journal as it is.
func (h *harness) halt() {
	h.stop()
	<-h.done
	h.done <- context.Canceled
}

func TestAnItemDeliveredTwiceRunsOnce(t *testing.T) {
	executor := &counting{}
	plane := &fakeControlPlane{}
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{v1.KindSecurityReport: executor.run})

	first, created, err := h.runner.Accept(reportItem())
	if err != nil || !created || first.State != v1.ResultRunning || first.Attempt != 1 {
		t.Fatalf("first delivery: %+v %v %v", first, created, err)
	}
	eventually(t, "the item succeeds", func() bool { return plane.lastState(reportID) == v1.ResultSucceeded })

	// The second delivery, through agent:80 as the gateway sends it, is answered from the journal.
	body, _ := v1.Encode(reportItem())
	response := httptest.NewRecorder()
	h.runner.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/v1/work", strings.NewReader(string(body))))
	var again v1.Result
	if response.Code != http.StatusAccepted || v1.Decode(response.Body.Bytes(), &again) != nil {
		t.Fatalf("second delivery: %d %s", response.Code, response.Body)
	}
	if again.State != v1.ResultSucceeded || again.Attempt != 1 || again.Output == nil || *again.Output != "done" {
		t.Fatalf("second delivery answered %+v", again)
	}
	time.Sleep(50 * time.Millisecond)
	if runs := executor.runs.Load(); runs != 1 {
		t.Fatalf("ran %d times", runs)
	}
}

func TestAnInterruptedOperationIsAnsweredFailedAndNeverRunAgain(t *testing.T) {
	directory := t.TempDir()
	executor := &counting{crash: true}
	first := start(t, directory, &fakeControlPlane{}, map[v1.Kind]Executor{v1.KindSecurityReport: executor.run})
	if _, _, err := first.runner.Accept(reportItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the item starts", func() bool { return executor.runs.Load() == 1 })
	// The Agent stops while the item runs: its outcome is never journalled.
	first.halt()

	plane := &fakeControlPlane{}
	again := &counting{}
	start(t, directory, plane, map[v1.Kind]Executor{v1.KindSecurityReport: again.run})
	eventually(t, "the interruption is reported", func() bool { return plane.lastState(reportID) == v1.ResultFailed })
	result := plane.received()[len(plane.received())-1]
	if result.Error == nil || *result.Error != interruptedError || result.Attempt != 1 {
		t.Fatalf("result %+v", result)
	}
	time.Sleep(50 * time.Millisecond)
	if again.runs.Load() != 0 {
		t.Fatal("ran the interrupted operation again")
	}
}

func TestAnInterruptedDocumentIsAppliedAgainAsTheNextAttempt(t *testing.T) {
	directory := t.TempDir()
	executor := &counting{crash: true}
	first := start(t, directory, &fakeControlPlane{}, map[v1.Kind]Executor{v1.KindSecurityDesired: executor.run})
	if _, _, err := first.runner.Accept(desiredItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the item starts", func() bool { return executor.runs.Load() == 1 })
	first.halt()

	plane := &fakeControlPlane{}
	again := &counting{}
	start(t, directory, plane, map[v1.Kind]Executor{v1.KindSecurityDesired: again.run})
	eventually(t, "the document is applied", func() bool { return plane.lastState(desiredID) == v1.ResultSucceeded })
	results := plane.received()
	if last := results[len(results)-1]; last.Attempt != 2 || again.runs.Load() != 1 {
		t.Fatalf("result %+v after %d runs", last, again.runs.Load())
	}
}

func TestAResultLostBeforeItsAcknowledgementIsSentAgainAfterARestart(t *testing.T) {
	directory := t.TempDir()
	executor := &counting{}
	down := &fakeControlPlane{failures: 1 << 30}
	first := start(t, directory, down, map[v1.Kind]Executor{v1.KindSecurityReport: executor.run})
	if _, _, err := first.runner.Accept(reportItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the outcome is journalled", func() bool {
		entry, _ := first.runner.config.Journal.Get(reportID)
		return entry.State == v1.ResultSucceeded
	})
	first.halt()

	plane := &fakeControlPlane{}
	start(t, directory, plane, map[v1.Kind]Executor{v1.KindSecurityReport: executor.run})
	eventually(t, "the result is sent again", func() bool { return plane.lastState(reportID) == v1.ResultSucceeded })
	time.Sleep(50 * time.Millisecond)
	if sent := len(plane.received()); sent != 1 || executor.runs.Load() != 1 {
		t.Fatalf("sent %d results after %d runs", sent, executor.runs.Load())
	}
}

func TestAResultIsSentUntilTheControlPlaneHasIt(t *testing.T) {
	executor := &counting{}
	plane := &fakeControlPlane{failures: 3}
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{v1.KindSecurityReport: executor.run})
	if _, _, err := h.runner.Accept(reportItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the result arrives", func() bool { return plane.lastState(reportID) == v1.ResultSucceeded })
	entry, _ := h.runner.config.Journal.Get(reportID)
	if !entry.acknowledged() {
		t.Fatalf("entry %+v", entry)
	}
	before := len(plane.received())
	kick(h.runner.send)
	time.Sleep(50 * time.Millisecond)
	if after := len(plane.received()); after != before {
		t.Fatalf("sent an acknowledged result again: %d then %d", before, after)
	}
}

func TestAResultTheControlPlaneDoesNotKnowIsDropped(t *testing.T) {
	plane := &fakeControlPlane{unknown: true}
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{v1.KindSecurityReport: (&counting{}).run})
	if _, _, err := h.runner.Accept(reportItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the result is acknowledged", func() bool {
		entry, _ := h.runner.config.Journal.Get(reportID)
		return entry.State == v1.ResultSucceeded && entry.acknowledged()
	})
}

func TestAPulledItemTheJournalHasIsAnsweredAgainWithoutRunning(t *testing.T) {
	executor := &counting{}
	plane := &fakeControlPlane{}
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{v1.KindSecurityReport: executor.run})
	plane.mu.Lock()
	plane.pending = []v1.Work{reportItem()}
	plane.mu.Unlock()
	h.runner.Wake()
	eventually(t, "the pulled item succeeds", func() bool { return plane.lastState(reportID) == v1.ResultSucceeded })
	sent := len(plane.received())

	// The control plane still lists it: it lacks the result, which the Agent sends again from its journal.
	response := httptest.NewRecorder()
	h.runner.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/v1/wake", strings.NewReader(`{}`)))
	if response.Code != http.StatusAccepted || response.Body.String() != "{}" {
		t.Fatalf("wake: %d %s", response.Code, response.Body)
	}
	eventually(t, "the result is sent again", func() bool { return len(plane.received()) > sent })
	if runs := executor.runs.Load(); runs != 1 || plane.pulls.Load() < 2 {
		t.Fatalf("ran %d times after %d pulls", runs, plane.pulls.Load())
	}
}

func TestItemsTheAgentCannotRunAreAnsweredFailedWithTheReason(t *testing.T) {
	plane := &fakeControlPlane{}
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{v1.KindSecurityReport: (&counting{}).run})
	late := reportItem()
	late.Deadline = time.Now().Add(-time.Second)
	for _, check := range []struct {
		work   v1.Work
		reason string
	}{
		{item("0a1b2c3d-0001-4000-8000-000000000001", "volumes.shrink", `{}`), `unknown work kind "volumes.shrink"`},
		{item("0a1b2c3d-0002-4000-8000-000000000002", v1.KindTerminalOpen,
			`{"sessionId":"0a1b2c3d-0003-4000-8000-000000000003"}`),
			`work kind "terminal.open" needs the capability "terminal", which this Agent does not have`},
		{item("0a1b2c3d-0004-4000-8000-000000000004", v1.KindSecurityOperation, `{"action":"UPDATE_ALL","kernel":null}`),
			`this Agent cannot run work kind "security.operation" yet`},
		{item("0a1b2c3d-0005-4000-8000-000000000005", v1.KindSecurityReport, `{"extra":1}`), `work kind "security.report"`},
		{late, lateError},
	} {
		result, created, err := h.runner.Accept(check.work)
		if err != nil || !created || result.State != v1.ResultFailed || result.Error == nil ||
			!strings.Contains(*result.Error, check.reason) {
			t.Errorf("%s: %+v %v %v", check.work.Kind, result, created, err)
		}
	}
	if _, _, err := h.runner.Accept(item("../etc/passwd", v1.KindSecurityReport, `{}`)); err == nil {
		t.Fatal("accepted a work ID that is not a UUID")
	}
}

// syncBuffer is a log written by the Runner's goroutines and read by the test.
type syncBuffer struct {
	mutex sync.Mutex
	text  strings.Builder
}

func (b *syncBuffer) Write(line []byte) (int, error) {
	b.mutex.Lock()
	defer b.mutex.Unlock()
	return b.text.Write(line)
}

func (b *syncBuffer) String() string {
	b.mutex.Lock()
	defer b.mutex.Unlock()
	return b.text.String()
}

// The installer shows the Agent's last messages when what it waits for does not come, so they say why work failed.
func TestWorkThatFailsIsLoggedWithItsReason(t *testing.T) {
	logged, previous := &syncBuffer{}, slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(logged, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })
	h := start(t, t.TempDir(), &fakeControlPlane{}, map[v1.Kind]Executor{
		v1.KindSecurityReport: func(context.Context, v1.Work, any) Outcome { return Failed(errors.New("nft is missing")) },
	})
	if _, _, err := h.runner.Accept(reportItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the failure is logged", func() bool {
		return strings.Contains(logged.String(), "nft is missing") && strings.Contains(logged.String(), "security.report")
	})
}

func TestAnExecutorThatPanicsFailsItsItem(t *testing.T) {
	plane := &fakeControlPlane{}
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{
		v1.KindSecurityReport: func(context.Context, v1.Work, any) Outcome { panic("boom") },
	})
	if _, _, err := h.runner.Accept(reportItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the item fails", func() bool { return plane.lastState(reportID) == v1.ResultFailed })
}

func TestAKindsResultDataIsSent(t *testing.T) {
	plane := &fakeControlPlane{}
	removal := item(keyID, v1.KindSecurityKeyRemoval, `{"account":"root","fingerprint":"SHA256:`+strings.Repeat("A", 43)+`"}`)
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{
		v1.KindSecurityKeyRemoval: func(context.Context, v1.Work, any) Outcome {
			return Outcome{State: v1.ResultSucceeded, Data: v1.SecurityKeyRemovalResult{Removed: 2}}
		},
	})
	if _, _, err := h.runner.Accept(removal); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the item succeeds", func() bool { return plane.lastState(keyID) == v1.ResultSucceeded })
	results := plane.received()
	if data := string(results[len(results)-1].Data); data != `{"removed":2}` {
		t.Fatalf("data %s", data)
	}
}

func TestTheHandlerRefusesWhatIsNotAWorkItem(t *testing.T) {
	h := start(t, t.TempDir(), &fakeControlPlane{}, nil)
	for _, check := range []struct {
		method, path, body string
		status             int
	}{
		{http.MethodPost, "/v1/work", `{"id":"x"}`, http.StatusBadRequest},
		{http.MethodPost, "/v1/work", strings.Repeat("x", maxWorkBytes+1), http.StatusRequestEntityTooLarge},
		{http.MethodGet, "/v1/work", ``, http.StatusNotFound},
		{http.MethodPost, "/v1/terminal/x", `{}`, http.StatusNotFound},
	} {
		response := httptest.NewRecorder()
		h.runner.Handler().ServeHTTP(response, httptest.NewRequest(check.method, check.path, strings.NewReader(check.body)))
		var answer v1.ErrorAnswer
		if response.Code != check.status || v1.Decode(response.Body.Bytes(), &answer) != nil {
			t.Errorf("%s %s: %d %s", check.method, check.path, response.Code, response.Body)
		}
	}
}

func TestTheJournalKeepsEntriesAcrossOpensAndPrunesOldOnes(t *testing.T) {
	directory := t.TempDir()
	journal, err := OpenJournal(filepath.Join(directory, "journal"))
	if err != nil {
		t.Fatal(err)
	}
	old := Entry{Work: reportItem(), Attempt: 1, State: v1.ResultSucceeded, UpdatedAt: time.Now().Add(-8 * 24 * time.Hour)}
	old.Acknowledged = old.stateKey()
	recent := Entry{Work: desiredItem(), Attempt: 1, State: v1.ResultSucceeded, UpdatedAt: time.Now().Add(-8 * 24 * time.Hour)}
	for _, entry := range []Entry{old, recent} {
		if _, created, err := journal.Create(entry); err != nil || !created {
			t.Fatal(err)
		}
	}
	// A temporary file a crash left behind is deleted when the journal opens.
	if err := os.WriteFile(filepath.Join(directory, "journal", ".entry-123"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(directory, "journal", reportID+".json"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("entry file %v %v", info, err)
	}
	reopened, err := OpenJournal(filepath.Join(directory, "journal"))
	if err != nil {
		t.Fatal(err)
	}
	if err := reopened.Prune(time.Now().Add(-keepEntries)); err != nil {
		t.Fatal(err)
	}
	if _, ok := reopened.Get(reportID); ok {
		t.Fatal("kept an old acknowledged entry")
	}
	if _, ok := reopened.Get(desiredID); !ok {
		t.Fatal("pruned an entry whose result the control plane does not have yet")
	}
	if _, err := os.Stat(filepath.Join(directory, "journal", reportID+".json")); !os.IsNotExist(err) {
		t.Fatalf("the pruned entry's file: %v", err)
	}
	if _, err := os.Stat(filepath.Join(directory, "journal", ".entry-123")); !os.IsNotExist(err) {
		t.Fatalf("the temporary file a crash left: %v", err)
	}
}

func TestOutputAndErrorsAreCutToTheResultsLimits(t *testing.T) {
	if got := tail("ab"+strings.Repeat("é", 10), 5); got != "éé" {
		t.Fatalf("tail %q", got)
	}
	if got := head(strings.Repeat("é", 10), 5); got != "éé" {
		t.Fatalf("head %q", got)
	}
	if got := head("short", 10); got != "short" {
		t.Fatalf("head %q", got)
	}
}

// An item journalled but never queued, as when the queue was full when it came, runs when it is delivered again.
func TestAnItemNeverStartedRunsWhenDeliveredAgain(t *testing.T) {
	executor := &counting{}
	plane := &fakeControlPlane{}
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{v1.KindSecurityReport: executor.run})
	if _, created, err := h.runner.config.Journal.Create(Entry{Work: reportItem(), Attempt: 1, State: v1.ResultRunning,
		UpdatedAt: time.Now()}); err != nil || !created {
		t.Fatal(err)
	}
	for range 2 {
		if _, created, err := h.runner.Accept(reportItem()); err != nil || created {
			t.Fatalf("accepted again: %v %v", created, err)
		}
	}
	eventually(t, "the item runs", func() bool { return plane.lastState(reportID) == v1.ResultSucceeded })
	time.Sleep(50 * time.Millisecond)
	if runs := executor.runs.Load(); runs != 1 {
		t.Fatalf("ran %d times", runs)
	}
}

// A result the control plane cannot take now is sent again later, but the results behind it go out meanwhile; one it
// refuses for good (400, 413) is dropped like one it does not know.
func TestOneResultThatCannotBeSentDoesNotHoldBackTheOthers(t *testing.T) {
	plane := &fakeControlPlane{failFor: map[string]error{
		reportID: errors.New("the control plane answered 500"),
		keyID:    ErrResultRefused,
	}}
	removal := item(keyID, v1.KindSecurityKeyRemoval, `{"account":"root","fingerprint":"SHA256:`+strings.Repeat("A", 43)+`"}`)
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{
		v1.KindSecurityReport:     (&counting{}).run,
		v1.KindSecurityDesired:    (&counting{}).run,
		v1.KindSecurityKeyRemoval: (&counting{}).run,
	})
	for _, work := range []v1.Work{reportItem(), removal, desiredItem()} {
		if _, _, err := h.runner.Accept(work); err != nil {
			t.Fatal(err)
		}
	}
	eventually(t, "the lockdown's result arrives", func() bool {
		return plane.lastState(desiredID) == v1.ResultSucceeded
	})
	eventually(t, "the refused result is dropped", func() bool {
		entry, _ := h.runner.config.Journal.Get(keyID)
		return entry.State == v1.ResultSucceeded && entry.acknowledged()
	})
	plane.mu.Lock()
	refusedTries := plane.tries[keyID]
	plane.mu.Unlock()
	time.Sleep(100 * time.Millisecond)
	plane.mu.Lock()
	defer plane.mu.Unlock()
	if plane.tries[keyID] != refusedTries || plane.tries[reportID] < 2 {
		t.Fatalf("tries %v", plane.tries)
	}
}

// A journal file that cannot be read is set aside, so one bad file never keeps the Agent from starting.
func TestACorruptEntryIsSetAsideAndTheJournalOpens(t *testing.T) {
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, reportID+".json"), []byte(`{"work":`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(directory, keyID+".json"), []byte(`{"work":{"id":"`+desiredID+`"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	journal, err := OpenJournal(directory)
	if err != nil {
		t.Fatal(err)
	}
	if len(journal.Entries()) != 0 {
		t.Fatalf("entries %+v", journal.Entries())
	}
	for _, id := range []string{reportID, keyID} {
		if _, err := os.Stat(filepath.Join(directory, id+".corrupt")); err != nil {
			t.Errorf("%s was not set aside: %v", id, err)
		}
	}
}

// Old entries go while the Agent runs, not only when it starts.
func TestTheJournalIsPrunedWhileTheAgentRuns(t *testing.T) {
	journal, err := OpenJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	plane := &fakeControlPlane{}
	runner := NewRunner(Config{Journal: journal, ControlPlane: plane, Every: 20 * time.Millisecond})
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- runner.Run(ctx) }()
	// Running: the refusal of an item it has no executor for is delivered.
	if _, _, err := runner.Accept(desiredItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the runner runs", func() bool { return plane.lastState(desiredID) == v1.ResultFailed })
	defer func() {
		stop()
		<-done
	}()
	old := Entry{Work: reportItem(), Attempt: 1, State: v1.ResultSucceeded, UpdatedAt: time.Now().Add(-8 * 24 * time.Hour)}
	old.Acknowledged = old.stateKey()
	if _, _, err := journal.Create(old); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the old entry is pruned", func() bool {
		_, ok := journal.Get(reportID)
		return !ok
	})
}

// Work a stopped Agent left queued runs in the order it arrived, whatever it touched last: an older lockdown never
// lands after a newer one.
func TestInterruptedWorkResumesInTheOrderItArrived(t *testing.T) {
	directory := t.TempDir()
	now := time.Now().UTC()
	write := func(id, revision string, acceptedAt, updatedAt time.Time) {
		work := desiredItem()
		work.ID, work.Revision = id, &revision
		data, err := json.Marshal(map[string]any{"work": work, "attempt": 1, "state": v1.ResultRunning,
			"started": false, "output": nil, "error": nil, "data": nil, "acknowledged": "",
			"acceptedAt": acceptedAt, "updatedAt": updatedAt})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(directory, id+".json"), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	older, newer := "0a1b2c3d-0021-4000-8000-000000000021", "0a1b2c3d-0022-4000-8000-000000000022"
	write(older, "r1", now.Add(-2*time.Minute), now)
	write(newer, "r2", now.Add(-time.Minute), now.Add(-time.Minute))
	var mu sync.Mutex
	var ran []string
	plane := &fakeControlPlane{}
	start(t, directory, plane, map[v1.Kind]Executor{
		v1.KindSecurityDesired: func(_ context.Context, item v1.Work, _ any) Outcome {
			mu.Lock()
			defer mu.Unlock()
			ran = append(ran, *item.Revision)
			return Outcome{State: v1.ResultSucceeded}
		},
	})
	eventually(t, "both run", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(ran) == 2
	})
	if strings.Join(ran, ",") != "r1,r2" {
		t.Fatalf("ran %v", ran)
	}
}

// A result the control plane keeps failing is tried again on its own growing wait, not at every other result's kick.
func TestAResultThatKeepsFailingWaitsOutItsBackoffAcrossKicks(t *testing.T) {
	plane := &fakeControlPlane{failFor: map[string]error{reportID: errors.New("the control plane answered 500")}}
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{v1.KindSecurityReport: (&counting{}).run})
	if _, _, err := h.runner.Accept(reportItem()); err != nil {
		t.Fatal(err)
	}
	// Kick every 3 ms until the result was tried three times, at least 60 kicks in all: a slow or loaded machine (the
	// race detector on a busy CI runner tried once in the first 180 ms) only takes longer. Waits of 10, 20, 40, 80 ms
	// and on allow at most about eight tries in the 2 s the loop may run, while it kicks hundreds of times.
	tries := func() int {
		plane.mu.Lock()
		defer plane.mu.Unlock()
		return plane.tries[reportID]
	}
	kicks := 0
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); kicks++ {
		if kicks >= 60 && tries() >= 3 {
			break
		}
		kick(h.runner.send)
		time.Sleep(3 * time.Millisecond)
	}
	if n := tries(); n < 3 || n > 10 || n*5 > kicks {
		t.Fatalf("tried %d times in %d kicks", n, kicks)
	}
}

const updateID = "0a1b2c3d-0016-4000-8000-000000000016"

var updateItem = func() v1.Work {
	return item(updateID, v1.KindUpdate, `{"release":"","releaseSignature":"","version":"0.9.0","sha256":"","size":1}`)
}

// handingOver hands its item over: it started something that outlives the Agent.
func handingOver(runs *atomic.Int32) Executor {
	return func(context.Context, v1.Work, any) Outcome {
		runs.Add(1)
		return Outcome{State: v1.ResultRunning}
	}
}

// ranAfter accepts the report item, which a runner runs after every item queued before it, and waits until its
// outcome is sent: the runner is then done with those items.
func ranAfter(t *testing.T, h *harness) {
	t.Helper()
	if _, _, err := h.runner.Accept(reportItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the report is sent", func() bool { return h.plane.lastState(reportID) == v1.ResultSucceeded })
}

func TestAHandedOverItemStaysRunningUntilItIsFinished(t *testing.T) {
	var runs atomic.Int32
	plane := &fakeControlPlane{}
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{v1.KindUpdate: handingOver(&runs),
		v1.KindSecurityReport: (&counting{}).run})
	if _, _, err := h.runner.Accept(updateItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the item starts", func() bool { return runs.Load() == 1 })
	eventually(t, "the item is sent as running", func() bool { return plane.lastState(updateID) == v1.ResultRunning })
	ranAfter(t, h)
	if entry, _ := h.runner.config.Journal.Get(updateID); entry.State != v1.ResultRunning || runs.Load() != 1 {
		t.Fatalf("a handed-over item became %+v after %d runs", entry, runs.Load())
	}
	if err := h.runner.Finish(updateID, Outcome{State: v1.ResultRolledBack, Error: "did not confirm"}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the outcome is sent", func() bool { return plane.lastState(updateID) == v1.ResultRolledBack })
	// A finished item keeps its state.
	if err := h.runner.Finish(updateID, Outcome{State: v1.ResultSucceeded}); err != nil {
		t.Fatal(err)
	}
	if entry, _ := h.runner.config.Journal.Get(updateID); entry.State != v1.ResultRolledBack {
		t.Fatalf("finished twice: %+v", entry)
	}
	if err := h.runner.Finish("0a1b2c3d-0099-4000-8000-000000000099", Outcome{State: v1.ResultSucceeded}); !errors.Is(err, ErrNotJournalled) {
		t.Fatalf("finished an item the journal does not have: %v", err)
	}
}

func TestAHeldItemIsNeitherFailedNorRunAgainAfterARestart(t *testing.T) {
	directory := t.TempDir()
	var runs atomic.Int32
	first := start(t, directory, &fakeControlPlane{}, map[v1.Kind]Executor{v1.KindUpdate: handingOver(&runs)})
	if _, _, err := first.runner.Accept(updateItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the item starts", func() bool { return runs.Load() == 1 })
	first.halt()

	plane := &fakeControlPlane{}
	held := startWith(t, directory, plane, Config{Executors: map[v1.Kind]Executor{v1.KindUpdate: handingOver(&runs),
		v1.KindSecurityReport: (&counting{}).run}, Held: func(entry Entry) bool { return entry.Work.ID == updateID }})
	// The runner settles its journal before it runs anything, so it has settled the held item by now.
	ranAfter(t, held)
	if entry, _ := held.runner.config.Journal.Get(updateID); entry.State != v1.ResultRunning || runs.Load() != 1 ||
		plane.lastState(updateID) == v1.ResultFailed {
		t.Fatalf("a held item became %+v after %d runs", entry, runs.Load())
	}
	held.halt()

	// Without the hold the Agent cannot know how far it got, as for any operation.
	plane = &fakeControlPlane{}
	start(t, directory, plane, map[v1.Kind]Executor{v1.KindUpdate: handingOver(&runs)})
	eventually(t, "the interruption is reported", func() bool { return plane.lastState(updateID) == v1.ResultFailed })
}

// The finalize unit, another process, waits on this before it removes the journal (install).
func TestDeliveredIsTrueOnceTheControlPlaneAcceptedTheFinalState(t *testing.T) {
	directory := t.TempDir()
	journal, err := OpenJournal(directory)
	if err != nil {
		t.Fatal(err)
	}
	const id = "0a1b2c3d-0002-4000-8000-000000000002"
	if delivered, err := Delivered(directory, id); err != nil || delivered {
		t.Fatalf("an unknown item delivered: %v %v", delivered, err)
	}
	if _, _, err := journal.Create(Entry{Work: v1.Work{ID: id, Kind: v1.KindCleanup}, Attempt: 1, State: v1.ResultRunning}); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*Entry){
		func(e *Entry) { e.Acknowledged = "1:RUNNING" },
		func(e *Entry) { e.State = v1.ResultSucceeded },
	} {
		if _, err := journal.Update(id, change); err != nil {
			t.Fatal(err)
		}
		if delivered, err := Delivered(directory, id); err != nil || delivered {
			t.Fatalf("delivered before its final state was accepted: %v %v", delivered, err)
		}
	}
	if _, err := journal.Update(id, func(e *Entry) { e.Acknowledged = "1:SUCCEEDED" }); err != nil {
		t.Fatal(err)
	}
	if delivered, err := Delivered(directory, id); err != nil || !delivered {
		t.Fatalf("not delivered: %v %v", delivered, err)
	}
	if _, err := Delivered(directory, "../x"); err == nil {
		t.Fatal("read a path that is not a work ID")
	}
}

func TestProgressSendsAHandedOverItemsDataAgainWhileItRuns(t *testing.T) {
	var runs atomic.Int32
	plane := &fakeControlPlane{}
	h := start(t, t.TempDir(), plane, map[v1.Kind]Executor{v1.KindUpdate: handingOver(&runs)})
	if _, _, err := h.runner.Accept(updateItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the item is sent as running", func() bool { return plane.lastState(updateID) == v1.ResultRunning })
	if err := h.runner.Progress(updateID, map[string]string{"address": "10.42.0.7"}); err != nil {
		t.Fatal(err)
	}
	withData := func() bool {
		for _, result := range plane.received() {
			if result.WorkID == updateID && result.State == v1.ResultRunning && string(result.Data) == `{"address":"10.42.0.7"}` {
				return true
			}
		}
		return false
	}
	eventually(t, "the data is sent on a RUNNING result", withData)
	eventually(t, "the data is acknowledged", func() bool {
		entry, _ := h.runner.config.Journal.Get(updateID)
		return entry.acknowledged()
	})
	if err := h.runner.Finish(updateID, Outcome{State: v1.ResultSucceeded}); err != nil {
		t.Fatal(err)
	}
	// A finished item keeps its data.
	if err := h.runner.Progress(updateID, map[string]string{"address": "10.42.0.8"}); err != nil {
		t.Fatal(err)
	}
	if entry, _ := h.runner.config.Journal.Get(updateID); entry.State != v1.ResultSucceeded || string(entry.Data) == `{"address":"10.42.0.8"}` {
		t.Fatalf("progress changed a finished item: %+v", entry)
	}
	if err := h.runner.Progress("0a1b2c3d-0099-4000-8000-000000000099", nil); !errors.Is(err, ErrNotJournalled) {
		t.Fatalf("progress of an item the journal does not have: %v", err)
	}
}

// What a handed-over item did survives a crash right after it: that it was about to start, and how it ended.
func TestTheStepsOfAHandedOverItemAreKeptAcrossARestart(t *testing.T) {
	directory := t.TempDir()
	var runs atomic.Int32
	hold := Config{Executors: map[v1.Kind]Executor{v1.KindUpdate: handingOver(&runs), v1.KindSecurityReport: (&counting{}).run},
		Held: func(entry Entry) bool { return entry.Work.ID == updateID }}
	first := startWith(t, directory, &fakeControlPlane{}, hold)
	if _, _, err := first.runner.Accept(updateItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the item starts", func() bool { return runs.Load() == 1 })
	if err := first.runner.Launching(updateID); err != nil {
		t.Fatal(err)
	}
	first.halt()

	second := startWith(t, directory, &fakeControlPlane{}, hold)
	if entry, _ := second.runner.config.Journal.Get(updateID); !entry.Launched || entry.Ended != nil {
		t.Fatalf("%+v", entry)
	}
	if err := second.runner.Ending(updateID, Outcome{State: v1.ResultFailed, Error: "exit 3", Output: "almost"}); err != nil {
		t.Fatal(err)
	}
	second.halt()

	// How it ended is known, and not told before it is finished.
	plane := &fakeControlPlane{}
	third := startWith(t, directory, plane, hold)
	ranAfter(t, third)
	entry, _ := third.runner.config.Journal.Get(updateID)
	if entry.State != v1.ResultRunning || entry.Ended == nil || plane.lastState(updateID) == v1.ResultFailed {
		t.Fatalf("%+v", entry)
	}
	outcome := entry.Ended.Outcome()
	if outcome.State != v1.ResultFailed || outcome.Error != "exit 3" || outcome.Output != "almost" {
		t.Fatalf("%+v", outcome)
	}
	if err := third.runner.Finish(updateID, outcome); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the end is sent", func() bool { return plane.lastState(updateID) == v1.ResultFailed })
}

// An operation whose entry cannot be read may have run, so it does not run when it is delivered again. A document does:
// applying it twice changes nothing.
func TestAnOperationWhoseEntryIsDamagedIsRefused(t *testing.T) {
	directory := t.TempDir()
	for _, id := range []string{updateID, desiredID} {
		if err := os.WriteFile(filepath.Join(directory, id+".json"), []byte(`{"work":`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	var runs atomic.Int32
	plane, documents := &fakeControlPlane{}, &counting{}
	h := start(t, directory, plane, map[v1.Kind]Executor{v1.KindUpdate: handingOver(&runs),
		v1.KindSecurityDesired: documents.run})
	result, _, err := h.runner.Accept(updateItem())
	if err != nil || result.State != v1.ResultFailed || result.Error == nil || *result.Error != damagedError {
		t.Fatalf("%+v %v", result, err)
	}
	if _, _, err := h.runner.Accept(desiredItem()); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the document is applied", func() bool { return plane.lastState(desiredID) == v1.ResultSucceeded })
	if runs.Load() != 0 {
		t.Fatal("the operation ran again")
	}
}
