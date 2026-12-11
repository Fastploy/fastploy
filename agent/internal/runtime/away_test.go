package runtime

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// containerd away, hung or too busy to answer: what runs goes on running, and what must stop stops all the same.

func newFlakyReconciler(t *testing.T) (*flakyRuntime, *Reconciler) {
	t.Helper()
	flaky := &flakyRuntime{fakeRuntime: newFakeRuntime()}
	flaky.set()
	r := newTestReconciler(t, flaky.fakeRuntime)
	r.Runtime = flaky
	return flaky, r
}

// setTask changes what the runtime says a container's task does.
func (f *fakeRuntime) setTask(id string, task TaskState) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.containers[id].task = task
}

func (f *fakeRuntime) killed(id string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.kills[id]
}

func TestAStoppedReplicaSaysSoOnlyOnceItsContainerIsGone(t *testing.T) {
	flaky, r := newFlakyReconciler(t)
	runReconciler(t, r)
	replica := testReplica("r-a")
	replica.Spec.GracePeriodSeconds = 60
	apply(t, r, "1", replica)
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })

	flaky.set("wait", "remove")
	replica.State = v1.ReplicaStop
	apply(t, r, "2", replica)
	eventually(t, "the stop is tried", func() bool { return flaky.failed("remove") > 0 })
	if phase := phaseOf(r, "r-a"); phase != v1.PhaseRunning {
		t.Fatalf("%s while the container runs", phase)
	}
	flaky.set()
	eventually(t, "it stopped", func() bool { return phaseOf(r, "r-a") == v1.PhaseStopped })
	if _, left := flaky.container("r-a"); left {
		t.Fatal("the container was left")
	}
}

func TestAReplicaToldToStopWhoseContainerMayRunSaysItRuns(t *testing.T) {
	flaky, r := newFlakyReconciler(t)
	replica := testReplica("r-a")
	flaky.adopt("r-a", map[string]string{LabelReplica: "r-a", LabelSpec: specHash(replica)}, TaskRunning)
	flaky.setTask("r-a", TaskUnknown)
	flaky.set("remove")
	runReconciler(t, r)
	replica.State = v1.ReplicaStop
	apply(t, r, "1", replica)
	eventually(t, "the stop is tried", func() bool { return flaky.failed("remove") > 0 })
	if phase := phaseOf(r, "r-a"); phase != v1.PhaseRunning {
		t.Fatalf("%s while the container may run", phase)
	}
	flaky.setTask("r-a", TaskRunning)
	flaky.set()
	eventually(t, "it stopped", func() bool { return phaseOf(r, "r-a") == v1.PhaseStopped })
}

func TestARunningContainerIsNotRestartedBecauseItCannotBeWatchedYet(t *testing.T) {
	flaky, r := newFlakyReconciler(t)
	flaky.set("wait")
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"))
	eventually(t, "the watch is tried", func() bool { return flaky.failed("wait") > 0 })
	flaky.set()
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	if starts := flaky.count("start r-a"); starts != 1 || statusOf(r, "r-a").Restarts != 0 {
		t.Fatalf("%d starts, %+v", starts, statusOf(r, "r-a"))
	}
}

func TestAContainerWhoseStateIsUnknownIsAdoptedOnceItIsKnown(t *testing.T) {
	fake := newFakeRuntime()
	replica := testReplica("r-a")
	fake.adopt("r-a", map[string]string{LabelReplica: "r-a", LabelSpec: specHash(replica)}, TaskRunning)
	fake.setTask("r-a", TaskUnknown)
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	apply(t, r, "1", replica)
	eventually(t, "some passes", func() bool { fake.mu.Lock(); defer fake.mu.Unlock(); return fake.lists > 3 })
	fake.setTask("r-a", TaskRunning)
	eventually(t, "it is adopted", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	if calls := fake.called(); len(calls) != 0 {
		t.Fatalf("a container that ran all along was touched: %v", calls)
	}
}

func TestATaskWhoseSidecarsStateIsUnknownKeepsItsSidecar(t *testing.T) {
	fake := newFakeRuntime()
	fake.adopt("t1", leftTask("t1"), TaskRunning)
	fake.adopt("t1-database", map[string]string{LabelSidecar: "t1", LabelWork: taskWork, LabelNetwork: NetworkJoined},
		TaskRunning)
	fake.setTask("t1-database", TaskUnknown)
	tasks, recorder, ctx := newTestTasks(t, fake)
	tasks.Resume(ctx, []work.Entry{launchedEntry(withDatabase(testTask("t1", 60)))})
	eventually(t, "a second look", func() bool {
		fake.mu.Lock()
		defer fake.mu.Unlock()
		return fake.lists > 1 || len(fake.calls) > 0
	})
	fake.setTask("t1-database", TaskRunning)
	eventually(t, "it is adopted", func() bool { return recorder.address(taskWork) != "" })
	if calls := fake.called(); len(calls) != 0 {
		t.Fatalf("a sidecar that ran all along was touched: %v", calls)
	}
	fake.exitTask("t1", 0, false)
	if outcome := waitOutcome(t, recorder, taskWork); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
}

func TestATaskWhoseStateIsUnknownIsNotToldEndedWhileItsContainerStays(t *testing.T) {
	flaky, tasks, recorder, ctx := newFlakyTasks(t)
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitRunning(t, flaky.fakeRuntime, recorder, "t1", taskWork)
	flaky.set("remove")
	flaky.fakeRuntime.mu.Lock()
	waiters := flaky.containers["t1"].exits
	flaky.containers["t1"].task = TaskUnknown
	flaky.fakeRuntime.mu.Unlock()
	waiters[0] <- Exit{Code: 255, Unknown: true}
	eventually(t, "the removal is tried again", func() bool {
		_, told := recorder.outcome(taskWork)
		return told || flaky.failed("remove") > 1
	})
	if _, told := recorder.outcome(taskWork); told {
		t.Fatal("the end was told while the container may run")
	}
	flaky.set()
	waitOutcome(t, recorder, taskWork)
	if _, left := flaky.container("t1"); left {
		t.Fatal("the container was kept")
	}
}

// hungRuntime is a containerd that takes requests and answers none between hang and the end of the test.
type hungRuntime struct {
	*fakeRuntime
	hung, over chan struct{}
}

func newHungRuntime(fake *fakeRuntime) *hungRuntime {
	return &hungRuntime{fakeRuntime: fake, hung: make(chan struct{}), over: make(chan struct{})}
}

func (h *hungRuntime) hang(t *testing.T) {
	close(h.hung)
	t.Cleanup(func() { close(h.over) })
}

func (h *hungRuntime) answer(ctx context.Context) error {
	select {
	case <-h.hung:
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-h.over:
			return errAway
		}
	default:
		return nil
	}
}

func (h *hungRuntime) List(ctx context.Context) ([]Container, error) {
	if err := h.answer(ctx); err != nil {
		return nil, err
	}
	return h.fakeRuntime.List(ctx)
}

func (h *hungRuntime) Wait(ctx context.Context, id string) (<-chan Exit, error) {
	if err := h.answer(ctx); err != nil {
		return nil, err
	}
	return h.fakeRuntime.Wait(ctx, id)
}

func (h *hungRuntime) Signal(ctx context.Context, id string, signal syscall.Signal) error {
	if err := h.answer(ctx); err != nil {
		return err
	}
	return h.fakeRuntime.Signal(ctx, id, signal)
}

func TestAFencedDatabaseStopsWhileContainerdDoesNotAnswer(t *testing.T) {
	hung := newHungRuntime(newFakeRuntime())
	fences := &fakeFences{fenced: map[string]string{}}
	r := fencedReconciler(t, hung.fakeRuntime, fences)
	r.Runtime, r.FenceGrace = hung, 50*time.Millisecond
	runReconciler(t, r)
	database := postgresReplica("r-a")
	applyOwned(t, r, "1", []v1.OwnershipEpoch{{Workload: PostgresWorkload(database.App), Epoch: 1}}, database)
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })

	hung.hang(t)
	fences.set(func(f *fakeFences) { f.fenced[PostgresWorkload(database.App)] = "the lease expired" })
	r.Kick()
	eventually(t, "its processes are killed", func() bool { return hung.killed("r-a") > 0 })
}

func TestAFencedRunStopsWhileContainerdDoesNotAnswer(t *testing.T) {
	c := newCronTest(t)
	hung := newHungRuntime(c.fake)
	c.tasks.Reconciler.Runtime = hung
	c.at(0)
	c.running("run-1")
	hung.hang(t)
	c.lease.set(func(l *fakeLease) { l.denied[CronWorkload("backup")] = "the lease expired" })
	c.at(time.Second)
	eventually(t, "its processes are killed", func() bool { return hung.killed("run-1") > 0 })
}

func TestKillWritesToTheContainersCgroup(t *testing.T) {
	c := &Containerd{Cgroups: t.TempDir()}
	if err := c.Kill("r-gone"); err != nil {
		t.Fatalf("a container that is gone: %v", err)
	}
	kill := filepath.Join(c.Cgroups, "r-a", "cgroup.kill")
	if err := os.MkdirAll(filepath.Dir(kill), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(kill, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := c.Kill("r-a"); err != nil {
		t.Fatal(err)
	}
	if written, _ := os.ReadFile(kill); string(written) != "1" {
		t.Fatalf("%q", written)
	}
}

// The logger keeps an exited container's log open until its task is deleted, so its last output takes a while to read.
func TestACrashedContainerIsNotReadyWhileItsOutputIsRead(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"))
	eventually(t, "it is ready", func() bool { return statusOf(r, "r-a").Ready })
	logs, write := io.Pipe()
	ready, logged := make(chan struct{}), make(chan error, 1)
	go func() {
		logged <- RunLogger(r.Logs.Directory, "r-a", logs, strings.NewReader(""),
			func() error { close(ready); return nil })
	}()
	<-ready
	fake.exitTask("r-a", 1, false)
	eventually(t, "it is not ready", func() bool { return !statusOf(r, "r-a").Ready })
	if exit := statusOf(r, "r-a").LastExit; exit != nil {
		t.Fatalf("it was ready until its output was read: %+v", exit)
	}
	_ = write.Close()
	if err := <-logged; err != nil {
		t.Fatal(err)
	}
}

// A Server whose clock was ahead handled due times that had not come. Once the clock is right, the job fires on.
func TestAClockSetBackDoesNotKeepAJobFromFiring(t *testing.T) {
	c := newCronTest(t)
	c.at(48 * time.Hour)
	c.at(time.Minute)
	started := c.nextID
	c.at(15 * time.Minute)
	if c.nextID != started+1 {
		t.Fatalf("the job did not fire at 10:15: %+v", c.runs())
	}
}
