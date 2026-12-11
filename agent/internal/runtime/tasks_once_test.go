package runtime

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

func leftTask(id string) map[string]string {
	return map[string]string{LabelTask: id, LabelWork: taskWork, LabelApp: "app-1", LabelEnvironment: "prod",
		LabelRole: v1.RoleTask, LabelAddress: "10.42.0.9",
		LabelDeadline: time.Now().Add(time.Hour).UTC().Format(time.RFC3339)}
}

func launchedEntry(run v1.TaskRun) work.Entry {
	entry := heldEntry(taskWork, run)
	entry.Launched = true
	return entry
}

// expectLost waits for the task's end and checks that it was not started and says what happened.
func expectLost(t *testing.T, fake *fakeRuntime, recorder *taskRecorder, id string) {
	t.Helper()
	outcome := waitOutcome(t, recorder, taskWork)
	data, ok := outcome.Data.(v1.TaskResult)
	if outcome.State != v1.ResultFailed || !ok || !data.Lost || data.ExitCode != nil || outcome.Error != lostError {
		t.Fatalf("%+v", outcome)
	}
	if fake.count("start "+id) != 0 {
		t.Fatalf("a task that may have run started again: %v", fake.called())
	}
	if _, left := fake.container(id); left {
		t.Fatal("the lost task's container was kept")
	}
}

func TestATaskWhoseServerRestartedIsLostAndNeverRunsAgain(t *testing.T) {
	for name, left := range map[string]bool{"its container without its process": true, "no container": false} {
		t.Run(name, func(t *testing.T) {
			fake := newFakeRuntime()
			if left {
				fake.adopt("t1", leftTask("t1"), TaskNone)
				fake.adopt("t1-database", map[string]string{LabelSidecar: "t1"}, TaskNone)
			}
			tasks, recorder, ctx := newTestTasks(t, fake)
			writeRun(t, tasks.Reconciler.Logs, "t1", time.Now(), "Migrating...")
			tasks.Resume(ctx, []work.Entry{launchedEntry(withDatabase(testTask("t1", 60)))})
			expectLost(t, fake, recorder, "t1")
			if outcome, _ := recorder.outcome(taskWork); outcome.Output != "Migrating...\n" {
				t.Fatalf("the output before the restart is gone: %q", outcome.Output)
			}
			if _, left := fake.container("t1-database"); left {
				t.Fatal("the lost task's sidecar was kept")
			}
		})
	}
}

func TestATaskThatNeverLaunchedRunsUnlessItsTimeToStartPassed(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	late := heldEntry(taskWork, testTask("t1", 60))
	late.Work.Deadline = time.Now().Add(-time.Minute)
	tasks.Resume(ctx, []work.Entry{late})
	if outcome := waitOutcome(t, recorder, taskWork); outcome.State != v1.ResultFailed || outcome.Error != awayError ||
		outcome.Data.(v1.TaskResult).Lost || fake.count("start t1") != 0 {
		t.Fatalf("%+v %v", outcome, fake.called())
	}
}

func TestATaskIsJournalledBeforeItStartsAndItsEndBeforeItsContainerGoes(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitRunning(t, fake, recorder, "t1", taskWork)
	fake.exitTask("t1", 0, false)
	waitOutcome(t, recorder, taskWork)
	want := "create t1, launching, start t1, ending SUCCEEDED, remove t1, finish"
	if got := strings.Join(fake.called()[1:], ", "); got != want {
		t.Fatalf("%s\nwant %s", got, want)
	}
}

func TestATaskWhoseStartCannotBeJournalledDoesNotStart(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	recorder.refuse = errors.New("no space left on device")
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	eventually(t, "the task's container goes", func() bool { return fake.count("remove t1") == 1 })
	recorder.mu.Lock()
	recorder.refuse = nil
	recorder.mu.Unlock()
	// The outcome is kept as soon as the disk takes it.
	outcome := waitOutcome(t, recorder, taskWork)
	if outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, "no space left") || fake.count("start t1") != 0 {
		t.Fatalf("%+v %v", outcome, fake.called())
	}
}

func TestATaskThatEndedBeforeTheAgentStoppedOnlyLeavesItsContainerToRemove(t *testing.T) {
	fake := newFakeRuntime()
	fake.adopt("t1", leftTask("t1"), TaskNone)
	tasks, recorder, ctx := newTestTasks(t, fake)
	entry := launchedEntry(testTask("t1", 60))
	entry.Ended = &work.Ending{State: v1.ResultSucceeded, Output: new("migrated"), Data: []byte(`{"exitCode":0}`)}
	tasks.Resume(ctx, []work.Entry{entry})
	outcome := waitOutcome(t, recorder, taskWork)
	if outcome.State != v1.ResultSucceeded || outcome.Output != "migrated" || fake.count("remove t1") != 1 ||
		fake.count("start t1") != 0 {
		t.Fatalf("%+v %v", outcome, fake.called())
	}
}

// flakyRuntime fails the calls a test names while containerd is away.
type flakyRuntime struct {
	*fakeRuntime
	mu   sync.Mutex
	away map[string]bool
	// failures counts the calls that failed.
	failures map[string]int
}

var errAway = errors.New("containerd does not answer")

func (f *flakyRuntime) set(calls ...string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.away = map[string]bool{}
	for _, call := range calls {
		f.away[call] = true
	}
}

func (f *flakyRuntime) fails(call string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.away[call] {
		if f.failures == nil {
			f.failures = map[string]int{}
		}
		f.failures[call]++
		return errAway
	}
	return nil
}

func (f *flakyRuntime) failed(call string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.failures[call]
}

func (f *flakyRuntime) List(ctx context.Context) ([]Container, error) {
	if err := f.fails("list"); err != nil {
		return nil, err
	}
	return f.fakeRuntime.List(ctx)
}

func (f *flakyRuntime) Wait(ctx context.Context, id string) (<-chan Exit, error) {
	if err := f.fails("wait"); err != nil {
		return nil, err
	}
	return f.fakeRuntime.Wait(ctx, id)
}

func (f *flakyRuntime) Remove(ctx context.Context, id string) error {
	if err := f.fails("remove"); err != nil {
		return err
	}
	return f.fakeRuntime.Remove(ctx, id)
}

func newFlakyTasks(t *testing.T, away ...string) (*flakyRuntime, *Tasks, *taskRecorder, context.Context) {
	t.Helper()
	flaky := &flakyRuntime{fakeRuntime: newFakeRuntime()}
	flaky.set(away...)
	tasks, recorder, ctx := newTestTasks(t, flaky.fakeRuntime)
	tasks.Reconciler.Runtime = flaky
	return flaky, tasks, recorder, ctx
}

func TestATaskOutlivesContainerdBeingAwayWhenTheAgentStarts(t *testing.T) {
	flaky, tasks, recorder, ctx := newFlakyTasks(t, "list", "wait")
	flaky.adopt("t1", leftTask("t1"), TaskRunning)
	run := testTask("t1", 60)
	run.CronJob = new("backup")
	tasks.Resume(ctx, []work.Entry{launchedEntry(run)})
	// It holds its Cron job's schedule back from the start.
	if !tasks.Running("backup") {
		t.Fatal("the task is not known while containerd is away")
	}
	flaky.set("wait")
	eventually(t, "the address is told", func() bool { return recorder.address(taskWork) == "10.42.0.9" })
	flaky.set()
	flaky.exitTask("t1", 0, false)
	outcome := waitOutcome(t, recorder, taskWork)
	if outcome.State != v1.ResultFailed && outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	if outcome.Data.(v1.TaskResult).ExitCode == nil || flaky.count("start t1") != 0 {
		t.Fatalf("%+v %v", outcome, flaky.called())
	}
}

func TestAnEndIsToldOnlyOnceTheContainerCannotRunAnyMore(t *testing.T) {
	flaky, tasks, recorder, ctx := newFlakyTasks(t)
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitRunning(t, flaky.fakeRuntime, recorder, "t1", taskWork)
	// Its watch ends while the container runs on, and the container cannot be removed.
	flaky.set("remove")
	flaky.fakeRuntime.mu.Lock()
	waiters := flaky.containers["t1"].exits
	flaky.fakeRuntime.mu.Unlock()
	waiters[0] <- Exit{Code: 255, Unknown: true}
	eventually(t, "the end is kept", func() bool { return flaky.count("ending FAILED") == 1 })
	if _, told := recorder.outcome(taskWork); told {
		t.Fatal("the end was told while the container ran")
	}
	flaky.set()
	if outcome := waitOutcome(t, recorder, taskWork); !outcome.Data.(v1.TaskResult).Lost {
		t.Fatalf("an exit nobody saw reads as the command's: %+v", outcome)
	}
	if _, left := flaky.container("t1"); left {
		t.Fatal("the container was kept")
	}
}

// The process's exit can come before its last lines are in the log, which is whole once its container is gone, and a
// Backup's last line is its result.
func TestATasksOutputHoldsTheLinesWrittenAfterItsExit(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitRunning(t, fake, recorder, "t1", taskWork)
	lines, write := io.Pipe()
	ready, logged := make(chan struct{}), make(chan error, 1)
	go func() {
		logged <- RunLogger(tasks.Reconciler.Logs.Directory, "t1", lines, strings.NewReader(""),
			func() error { close(ready); return nil })
	}()
	<-ready
	fake.exitTask("t1", 0, false)
	eventually(t, "the container is gone", func() bool { _, left := fake.container("t1"); return !left })
	if _, err := write.Write([]byte("the result\n")); err != nil {
		t.Fatal(err)
	}
	_ = write.Close()
	if outcome := waitOutcome(t, recorder, taskWork); outcome.Output != "the result\n" {
		t.Fatalf("%+v", outcome)
	}
	if err := <-logged; err != nil {
		t.Fatal(err)
	}
}

func TestContainersNoTaskOwnsAreRemoved(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitRunning(t, fake, recorder, "t1", taskWork)
	fake.adopt("t-left", leftTask("t-left"), TaskRunning)
	fake.adopt("t-left-database", map[string]string{LabelSidecar: "t-left"}, TaskRunning)
	fake.adopt("r-a", map[string]string{LabelReplica: "r-a"}, TaskRunning)
	tasks.sweep(ctx)
	var left []string
	containers, _ := fake.List(ctx)
	for _, container := range containers {
		left = append(left, container.ID)
	}
	if !slices.Equal(left, []string{"r-a", "t1"}) {
		t.Fatalf("left %v", left)
	}
}

// crash lets an Agent's first steps through, then fails every later one without effect, as if the Agent died there.
type crash struct {
	mu    sync.Mutex
	after int
	steps []string
	died  chan struct{}
}

func (c *crash) step(name string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.steps) >= c.after {
		select {
		case <-c.died:
		default:
			close(c.died)
		}
		return errAway
	}
	c.steps = append(c.steps, name)
	return nil
}

type crashingRuntime struct {
	*fakeRuntime
	crash *crash
}

func (c crashingRuntime) Create(ctx context.Context, create Create) error {
	if err := c.crash.step("create"); err != nil {
		return err
	}
	return c.fakeRuntime.Create(ctx, create)
}

func (c crashingRuntime) Start(ctx context.Context, id string) (Started, error) {
	if err := c.crash.step("start"); err != nil {
		return Started{}, err
	}
	return c.fakeRuntime.Start(ctx, id)
}

func (c crashingRuntime) Remove(ctx context.Context, id string) error {
	if err := c.crash.step("remove"); err != nil {
		return err
	}
	return c.fakeRuntime.Remove(ctx, id)
}

type crashingItems struct {
	*work.Runner
	crash *crash
}

func (c crashingItems) Launching(id string) error {
	if err := c.crash.step("launching"); err != nil {
		return err
	}
	return c.Runner.Launching(id)
}

func (c crashingItems) Progress(id string, data any) error {
	if err := c.crash.step("progress"); err != nil {
		return err
	}
	return c.Runner.Progress(id, data)
}

func (c crashingItems) Ending(id string, outcome work.Outcome) error {
	if err := c.crash.step("ending"); err != nil {
		return err
	}
	return c.Runner.Ending(id, outcome)
}

func (c crashingItems) Finish(id string, outcome work.Outcome) error {
	if err := c.crash.step("finish"); err != nil {
		return err
	}
	return c.Runner.Finish(id, outcome)
}

type quietControlPlane struct{}

func (quietControlPlane) PendingWork(context.Context) ([]v1.Work, error) { return nil, nil }
func (quietControlPlane) SendResult(context.Context, v1.Result) error    { return nil }

// onceAgent is an Agent on a journal on disk and a runtime both outlive: it runs until the item ends or it dies, its
// task's command exiting with 0 as soon as it runs.
func onceAgent(t *testing.T, fake *fakeRuntime, directory string, dies *crash) work.Entry {
	t.Helper()
	journal, err := work.OpenJournal(directory)
	if err != nil {
		t.Fatal(err)
	}
	tasks, _, ctx := newTestTasks(t, fake)
	ctx, stop := context.WithCancel(ctx)
	tasks.Reconciler.Runtime = crashingRuntime{fakeRuntime: fake, crash: dies}
	runner := work.NewRunner(work.Config{Journal: journal, ControlPlane: quietControlPlane{},
		Executors: map[v1.Kind]work.Executor{v1.KindTaskRun: tasks.Run},
		Held:      func(entry work.Entry) bool { return entry.Work.Kind == v1.KindTaskRun }})
	tasks.Items = crashingItems{Runner: runner, crash: dies}
	tasks.Resume(ctx, journal.Entries())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = runner.Run(ctx)
	}()
	item := heldEntry(taskWork, testTask("t1", 60)).Work
	if _, _, err := runner.Accept(item); err != nil {
		t.Fatal(err)
	}
	eventually(t, "the item ends or the Agent dies", func() bool {
		select {
		case <-dies.died:
			return true
		default:
		}
		fake.exitTask("t1", 0, false)
		entry, _ := journal.Get(taskWork)
		return entry.Final()
	})
	stop()
	<-done
	tasks.Wait()
	entry, _ := journal.Get(taskWork)
	return entry
}

func TestAnAgentThatDiesAtAnyStepNeverRunsATaskTwice(t *testing.T) {
	whole := &crash{after: 100, died: make(chan struct{})}
	onceAgent(t, newFakeRuntime(), t.TempDir(), whole)
	if got := strings.Join(whole.steps, " "); got != "remove create launching start progress ending remove finish" {
		t.Fatalf("the steps of a task: %s", got)
	}
	for after := range whole.steps {
		for _, reboots := range []bool{false, true} {
			t.Run(fmt.Sprintf("after %d steps, reboot %v", after, reboots), func(t *testing.T) {
				fake, directory := newFakeRuntime(), t.TempDir()
				dies := &crash{after: after, died: make(chan struct{})}
				if entry := onceAgent(t, fake, directory, dies); entry.Final() {
					t.Fatalf("the Agent did not die: %+v", entry)
				}
				if reboots {
					fake.mu.Lock()
					for _, container := range fake.containers {
						container.task, container.pid, container.exit = TaskNone, 0, nil
					}
					fake.mu.Unlock()
				}
				entry := onceAgent(t, fake, directory, &crash{after: 100, died: make(chan struct{})})
				starts := fake.count("start t1")
				launched, started, ended := slices.Contains(dies.steps, "launching"), slices.Contains(dies.steps, "start"),
					slices.Contains(dies.steps, "ending")
				made := slices.Contains(dies.steps, "create")
				switch {
				case !made:
					if starts != 1 || entry.State != v1.ResultSucceeded {
						t.Fatalf("a task that never launched: %d starts, %+v", starts, entry)
					}
				case ended || started && !reboots:
					if starts != 1 || entry.State != v1.ResultSucceeded {
						t.Fatalf("a task whose exit was seen: %d starts, %+v", starts, entry)
					}
				default:
					if starts > 1 || started != (starts == 1) || entry.State != v1.ResultFailed ||
						!strings.Contains(string(entry.Data), `"lost":true`) {
						t.Fatalf("a task that may have run (launched %v): %d starts, %+v", launched, starts, entry)
					}
				}
				if _, left := fake.container("t1"); left {
					t.Fatal("the task's container was left")
				}
			})
		}
	}
}
