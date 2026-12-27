package runtime

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const testImage = "docker.io/library/nginx@sha256:0f3a1b2c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8"

func testReplica(id string) v1.Replica {
	return v1.Replica{ID: id, App: "app-" + id, Environment: "prod", Role: v1.RoleApp, Priority: v1.PriorityProduction,
		State: v1.ReplicaRun, Spec: v1.RuntimeSpec{Image: testImage, StopSignal: new("SIGTERM"), GracePeriodSeconds: 1,
			Volumes: []v1.VolumeMount{}}}
}

func newTestReconciler(t *testing.T, runtime *fakeRuntime) *Reconciler {
	t.Helper()
	return &Reconciler{Runtime: runtime, Store: Store{Directory: t.TempDir()}, Logs: Logs{Directory: t.TempDir()},
		Every:   20 * time.Millisecond,
		Backoff: func(crashes int) time.Duration { return time.Duration(crashes) * 20 * time.Millisecond },
		Check: func(string, int, v1.Probe) check {
			return func(context.Context) error { return nil }
		},
		Ports: func(int) []int { return nil },
	}
}

func runReconciler(t *testing.T, r *Reconciler) context.CancelFunc {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- r.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return cancel
}

func eventually(t *testing.T, what string, condition func() bool) {
	t.Helper()
	poll(t, 5*time.Second, 5*time.Millisecond, what, condition)
}

func apply(t *testing.T, r *Reconciler, revision string, replicas ...v1.Replica) {
	t.Helper()
	if err := r.Apply(Applied{Revision: revision, Document: v1.WorkloadsDesired{Replicas: replicas}}); err != nil {
		t.Fatal(err)
	}
}

func phaseOf(r *Reconciler, id string) string {
	for _, container := range r.Status().Containers {
		if container.ID == id {
			return container.Phase
		}
	}
	return ""
}

func statusOf(r *Reconciler, id string) v1.ContainerStatus {
	for _, container := range r.Status().Containers {
		if container.ID == id {
			return container
		}
	}
	return v1.ContainerStatus{}
}

func TestADocumentRunsItsReplicasWithTheirLabels(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	pooler := testReplica("r-b")
	pooler.Role = v1.RolePooler
	apply(t, r, "1", testReplica("r-a"), pooler)
	eventually(t, "both run", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning && phaseOf(r, "r-b") == v1.PhaseRunning })
	container, _ := fake.container("r-a")
	if container.labels[LabelReplica] != "r-a" || container.labels[LabelApp] != "app-r-a" ||
		container.labels[LabelEnvironment] != "prod" || container.labels[LabelRole] != v1.RoleApp ||
		container.labels[LabelSpec] != specHash(testReplica("r-a")) {
		t.Fatalf("labels %v", container.labels)
	}
	// A pooler's container carries its role, which the Traffic rules admit its address with.
	if container, _ := fake.container("r-b"); container.labels[LabelRole] != v1.RolePooler {
		t.Fatalf("the pooler's labels %v", container.labels)
	}
	status := statusOf(r, "r-a")
	if !status.Ready || status.ReadySince == nil || status.StartedAt == nil {
		t.Fatalf("status %+v", status)
	}
	if got := r.Status().Revision; got == nil || *got != "1" {
		t.Fatalf("revision %v", got)
	}
}

func TestACrashRestartsTheContainerAfterTheBackoffWithItsExit(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	if err := r.Logs.NewRun("r-a"); err != nil {
		t.Fatal(err)
	}
	writer, err := openLogWriter(r.Logs.dir("r-a"))
	if err != nil {
		t.Fatal(err)
	}
	_ = writer.write("stderr", []byte("panic: out of luck"))
	_ = writer.close()
	fake.exitTask("r-a", 2, false)
	eventually(t, "it runs again", func() bool { return fake.count("start r-a") == 2 })
	status := statusOf(r, "r-a")
	if status.Restarts != 1 || status.LastExit == nil || status.LastExit.Code != 2 ||
		status.LastExit.Output != "panic: out of luck\n" {
		t.Fatalf("status %+v exit %+v", status, status.LastExit)
	}
	container, _ := fake.container("r-a")
	if container.labels[LabelRestarts] != "1" {
		t.Fatalf("the new container's restarts label is %q", container.labels[LabelRestarts])
	}
	// Each run is a fresh container, as a Pod's restart is, and keeps the Replica's address.
	if fake.count("create r-a") != 2 || fake.count("remove r-a") != 1 {
		t.Fatalf("calls %v", fake.called())
	}
	if container.create.Labels[LabelAddress] != "10.42.0.3" || status.Address == nil || *status.Address != "10.42.0.3" {
		t.Fatalf("the restarted container asked for %q and runs with %v", container.create.Labels[LabelAddress], status.Address)
	}
}

// The first run asks for no address, and its status carries the one the container network gave.
func TestAStartedContainerReportsItsAddress(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"), testReplica("r-b"))
	eventually(t, "both run", func() bool {
		return phaseOf(r, "r-a") == v1.PhaseRunning && phaseOf(r, "r-b") == v1.PhaseRunning
	})
	a, b := statusOf(r, "r-a").Address, statusOf(r, "r-b").Address
	if a == nil || b == nil || *a == *b {
		t.Fatalf("addresses %v and %v", a, b)
	}
	if container, _ := fake.container("r-a"); container.create.Labels[LabelAddress] != "" {
		t.Fatalf("a first run asked for %q", container.create.Labels[LabelAddress])
	}
}

func TestAnOOMKillSaysSoAndTheBackoffGrows(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	var delays []int
	var mu atomic.Pointer[[]int]
	mu.Store(&delays)
	r.Backoff = func(crashes int) time.Duration {
		list := append(*mu.Load(), crashes)
		mu.Store(&list)
		return time.Millisecond
	}
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"))
	for run := 1; run <= 3; run++ {
		eventually(t, "it runs", func() bool { return fake.count("start r-a") == run && phaseOf(r, "r-a") == v1.PhaseRunning })
		fake.exitTask("r-a", 137, true)
	}
	eventually(t, "the third restart", func() bool { return fake.count("start r-a") == 4 })
	if got := *mu.Load(); !slices.Equal(got[:3], []int{1, 2, 3}) {
		t.Fatalf("crashes in a row %v", got)
	}
	exit := statusOf(r, "r-a").LastExit
	if exit == nil || !exit.OOMKilled || exit.Signal == nil || *exit.Signal != "SIGKILL" {
		t.Fatalf("exit %+v", exit)
	}
}

func TestARestartedAgentAdoptsARunningContainerWithoutRestartingIt(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	replica := testReplica("r-a")
	if err := r.Store.Save(Applied{Revision: "4", Document: v1.WorkloadsDesired{Replicas: []v1.Replica{replica}}}); err != nil {
		t.Fatal(err)
	}
	fake.adopt("r-a", map[string]string{LabelReplica: "r-a", LabelSpec: specHash(replica), LabelRestarts: "3",
		LabelAddress: "10.42.0.9"}, TaskRunning)
	started := time.Now().Add(-time.Hour)
	fake.containers["r-a"].startedAt = started
	runReconciler(t, r)
	eventually(t, "it is watched", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	if at := statusOf(r, "r-a").StartedAt; at == nil || !at.Equal(started) {
		t.Fatalf("it started at %v, not when its process did", at)
	}
	fake.passes(t, 3)
	if fake.count("start r-a") != 0 || fake.count("create r-a") != 0 {
		t.Fatalf("an adopted container was restarted: %v", fake.called())
	}
	if status := statusOf(r, "r-a"); status.Restarts != 3 || status.Address == nil || *status.Address != "10.42.0.9" {
		t.Fatalf("restarts %d, address %v", status.Restarts, status.Address)
	}
	fake.exitTask("r-a", 1, false)
	eventually(t, "a crash after adoption restarts it", func() bool { return fake.count("start r-a") == 1 })
}

// An Agent that restarts, as for its update, reports nothing new of a container that served all along: said to be not
// ready until its next check, it would leave its private address.
func TestAnAdoptedContainerGoesOnFromItsLastReportedStatus(t *testing.T) {
	started := time.Now().Add(-time.Hour)
	readySince := started.Add(time.Second)
	for name, test := range map[string]struct {
		processStart time.Time
		restarts     int
		ready        bool
	}{
		"the same start":                  {started.Add(-20 * time.Millisecond), 3, true},
		"a start the Agent did not see":   {started.Add(time.Minute), 3, false},
		"a restart since the last report": {started, 2, false},
	} {
		t.Run(name, func(t *testing.T) {
			fake := newFakeRuntime()
			r := newTestReconciler(t, fake)
			var answers atomic.Bool
			r.Check = func(string, int, v1.Probe) check {
				return func(ctx context.Context) error {
					if answers.Load() {
						return errors.New("nothing answers")
					}
					<-ctx.Done()
					return ctx.Err()
				}
			}
			replica := testReplica("r-a")
			replica.Spec.Readiness = &v1.Probe{TCP: &v1.TCPProbe{Port: 80}, PeriodSeconds: 1, TimeoutSeconds: 1,
				FailureThreshold: 2, SuccessThreshold: 1}
			r.Known = func(string) (v1.ContainerStatus, bool) {
				return v1.ContainerStatus{ID: "r-a", Phase: v1.PhaseRunning, Ready: true, Restarts: test.restarts,
					StartedAt: &started, ReadySince: &readySince, Ports: []int{80}}, true
			}
			_ = r.Store.Save(Applied{Revision: "4", Document: v1.WorkloadsDesired{Replicas: []v1.Replica{replica}}})
			fake.adopt("r-a", map[string]string{LabelReplica: "r-a", LabelSpec: specHash(replica), LabelRestarts: "3",
				LabelAddress: "10.42.0.9"}, TaskRunning)
			fake.containers["r-a"].startedAt = test.processStart
			runReconciler(t, r)
			eventually(t, "it is watched", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
			status := statusOf(r, "r-a")
			if status.Ready != test.ready || status.App != "app-r-a" || status.Address == nil {
				t.Fatalf("%+v", status)
			}
			if test.ready && (!status.StartedAt.Equal(started) || !status.ReadySince.Equal(readySince)) {
				t.Fatalf("started %v, ready since %v", status.StartedAt, status.ReadySince)
			}
			answers.Store(true)
			eventually(t, "failing checks still take it out", func() bool {
				status := statusOf(r, "r-a")
				return !status.Ready && status.Message != nil
			})
		})
	}
}

func TestAContainerThatStoppedWhileTheAgentWasAwayStartsAgain(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	replica := testReplica("r-a")
	_ = r.Store.Save(Applied{Revision: "4", Document: v1.WorkloadsDesired{Replicas: []v1.Replica{replica}}})
	fake.adopt("r-a", map[string]string{LabelReplica: "r-a", LabelSpec: specHash(replica)}, TaskStopped)
	runReconciler(t, r)
	eventually(t, "it starts", func() bool { return fake.count("start r-a") == 1 })
	if exit := statusOf(r, "r-a").LastExit; exit == nil || exit.Code != 1 {
		t.Fatalf("exit %+v", exit)
	}
}

// After a reboot every container is there without its task: the Agent starts it afresh, which is no crash, so the
// crashes in a row start at 0 while the restarts carry on; a crash loop after the boot still counts up.
func TestAServerRestartIsNoCrashButACrashLoopAfterItCounts(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	r.Backoff = func(int) time.Duration { return time.Millisecond }
	replica := testReplica("r-a")
	_ = r.Store.Save(Applied{Revision: "4", Document: v1.WorkloadsDesired{Replicas: []v1.Replica{replica}}})
	fake.adopt("r-a", map[string]string{LabelReplica: "r-a", LabelSpec: specHash(replica), LabelRestarts: "3",
		LabelCrashes: "2"}, TaskNone)
	runReconciler(t, r)
	eventually(t, "it starts", func() bool { return fake.count("start r-a") == 1 && phaseOf(r, "r-a") == v1.PhaseRunning })
	if status := statusOf(r, "r-a"); status.Crashes != 0 || status.Restarts != 3 || status.LastExit != nil {
		t.Fatalf("after the boot: crashes %d, restarts %d, exit %+v", status.Crashes, status.Restarts, status.LastExit)
	}
	if container, _ := fake.container("r-a"); container.labels[LabelCrashes] != "0" {
		t.Fatalf("the new container's crashes label is %q", container.labels[LabelCrashes])
	}
	for run := 1; run <= 2; run++ {
		fake.exitTask("r-a", 1, false)
		eventually(t, "it runs again", func() bool {
			return fake.count("start r-a") == run+1 && phaseOf(r, "r-a") == v1.PhaseRunning
		})
		if status := statusOf(r, "r-a"); status.Crashes != run || status.Restarts != 3+run {
			t.Fatalf("crash %d: crashes %d, restarts %d", run, status.Crashes, status.Restarts)
		}
	}
	if container, _ := fake.container("r-a"); container.labels[LabelCrashes] != "2" {
		t.Fatalf("the crashes label is %q", container.labels[LabelCrashes])
	}
}

// A restarted Agent keeps counting the crashes of a container that stopped while it was away.
func TestARestartedAgentKeepsCountingCrashesInARow(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	replica := testReplica("r-a")
	_ = r.Store.Save(Applied{Revision: "4", Document: v1.WorkloadsDesired{Replicas: []v1.Replica{replica}}})
	fake.adopt("r-a", map[string]string{LabelReplica: "r-a", LabelSpec: specHash(replica), LabelRestarts: "1",
		LabelCrashes: "1"}, TaskStopped)
	runReconciler(t, r)
	eventually(t, "it starts", func() bool { return fake.count("start r-a") == 1 })
	if status := statusOf(r, "r-a"); status.Crashes != 2 || status.Restarts != 2 {
		t.Fatalf("crashes %d, restarts %d", status.Crashes, status.Restarts)
	}
}

func TestANewSpecReplacesTheContainer(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	changed := testReplica("r-a")
	changed.Spec.Args = &[]string{"nginx", "-T"}
	apply(t, r, "2", changed)
	eventually(t, "the new spec runs", func() bool {
		container, ok := fake.container("r-a")
		return ok && container.labels[LabelSpec] == specHash(changed) && container.task == TaskRunning
	})
	if !slices.Contains(fake.called(), "signal r-a SIGTERM") {
		t.Fatalf("the old container was not stopped with its signal: %v", fake.called())
	}
}

func TestADroppedReplicaIsStoppedWithItsSignalThenKilledAfterGrace(t *testing.T) {
	fake := newFakeRuntime()
	fake.ignore[syscall.SIGTERM] = true
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"), testReplica("r-b"))
	eventually(t, "both run", func() bool { return phaseOf(r, "r-b") == v1.PhaseRunning && phaseOf(r, "r-a") == v1.PhaseRunning })
	started := time.Now()
	apply(t, r, "2", testReplica("r-a"))
	eventually(t, "r-b is gone", func() bool { _, ok := fake.container("r-b"); return !ok })
	if waited := time.Since(started); waited < time.Second {
		t.Fatalf("SIGKILL came after %s, inside the grace period", waited)
	}
	calls := strings.Join(fake.called(), "\n")
	if !strings.Contains(calls, "signal r-b SIGTERM\nsignal r-b SIGKILL\nremove r-b") {
		t.Fatalf("calls:\n%s", calls)
	}
	if _, ok := fake.container("r-a"); !ok {
		t.Fatal("r-a was touched")
	}
}

func TestAStoppedReplicaHasNoContainer(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	stopped := testReplica("r-a")
	stopped.State = v1.ReplicaStop
	apply(t, r, "2", stopped)
	eventually(t, "it stops", func() bool { _, ok := fake.container("r-a"); return !ok && phaseOf(r, "r-a") == v1.PhaseStopped })
}

// A Replica told to stop says it runs until its container is gone, then that it stopped: never that it pulls its
// image, which the control plane would show as an event.
func TestAStoppingReplicaNeverSaysItPulls(t *testing.T) {
	fake := newFakeRuntime()
	// The container ignores SIGTERM, so it stops only once its grace period ended.
	fake.ignore[syscall.SIGTERM] = true
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	stopped := testReplica("r-a")
	stopped.State = v1.ReplicaStop
	apply(t, r, "2", stopped)
	seen := map[string]bool{}
	eventually(t, "it stops", func() bool {
		phase := phaseOf(r, "r-a")
		seen[phase] = true
		return phase == v1.PhaseStopped
	})
	delete(seen, v1.PhaseRunning)
	delete(seen, v1.PhaseStopped)
	if len(seen) > 0 {
		t.Fatalf("a stopping Replica said %v", seen)
	}
}

func TestDrainingKeepsTheContainer(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	draining := testReplica("r-a")
	draining.State = v1.ReplicaDrain
	apply(t, r, "2", draining)
	fake.passes(t, 3)
	if fake.count("start r-a") != 1 || fake.count("remove r-a") != 0 {
		t.Fatalf("draining touched the container: %v", fake.called())
	}
}

func TestContainersNoReplicaOwnsAreRemovedOnceADocumentArrived(t *testing.T) {
	fake := newFakeRuntime()
	fake.adopt("r-old", map[string]string{LabelReplica: "r-old"}, TaskRunning)
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	fake.passes(t, 3)
	if _, ok := fake.container("r-old"); !ok {
		t.Fatal("a container was removed before any document arrived")
	}
	apply(t, r, "1", testReplica("r-a"))
	eventually(t, "the orphan is gone", func() bool { _, ok := fake.container("r-old"); return !ok })
}

func TestAPullFailureIsRetriedWithItsReason(t *testing.T) {
	fake := newFakeRuntime()
	fake.pullErr = errors.New("manifest unknown")
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"))
	eventually(t, "it backs off", func() bool {
		message := statusOf(r, "r-a").Message
		return phaseOf(r, "r-a") == v1.PhaseBackoff && message != nil && strings.Contains(*message, "manifest unknown")
	})
	eventually(t, "it tries again", func() bool { return fake.count("pull "+testImage) >= 2 })
}

func TestAStartingContainerReportsWhatItsStartupCheckGets(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	r.Check = func(string, int, v1.Probe) check {
		return func(context.Context) error { return errors.New("GET /missing on port 80 answered 404: Not Found") }
	}
	replica := testReplica("r-a")
	replica.Spec.Startup = &v1.Probe{HTTP: &v1.HTTPProbe{Port: 80, Path: "/missing"}, PeriodSeconds: 1,
		TimeoutSeconds: 1, FailureThreshold: 100, SuccessThreshold: 1}
	runReconciler(t, r)
	apply(t, r, "1", replica)
	// Long before its threshold restarts it, the control plane reads what the check got back.
	eventually(t, "it reports the failed check while it starts", func() bool {
		status := statusOf(r, "r-a")
		return status.Phase == v1.PhaseStarting && status.Message != nil &&
			*status.Message == "The startup check fails: GET /missing on port 80 answered 404: Not Found"
	})
}

func TestAFailedStartupCheckStopsTheContainer(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	r.Check = func(string, int, v1.Probe) check {
		return func(context.Context) error { return errors.New("GET / on port 80 answered 500: boom") }
	}
	replica := testReplica("r-a")
	replica.Spec.GracePeriodSeconds = 0
	replica.Spec.Startup = &v1.Probe{TCP: &v1.TCPProbe{Port: 80}, PeriodSeconds: 1, TimeoutSeconds: 1,
		FailureThreshold: 1, SuccessThreshold: 1}
	runReconciler(t, r)
	apply(t, r, "1", replica)
	eventually(t, "it is stopped and backs off", func() bool {
		message := statusOf(r, "r-a").Message
		return message != nil && strings.Contains(*message, "the startup check failed 1 times in a row: GET / on port 80 answered 500: boom")
	})
	if !slices.Contains(fake.called(), "signal r-a SIGTERM") {
		t.Fatalf("calls %v", fake.called())
	}
}

func TestAFailingReadinessCheckMakesItUnready(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	var failing atomic.Bool
	r.Check = func(string, int, v1.Probe) check {
		return func(context.Context) error {
			if failing.Load() {
				return errors.New("nothing answers")
			}
			return nil
		}
	}
	replica := testReplica("r-a")
	replica.Spec.Readiness = &v1.Probe{TCP: &v1.TCPProbe{Port: 80}, PeriodSeconds: 1, TimeoutSeconds: 1,
		FailureThreshold: 1, SuccessThreshold: 1}
	runReconciler(t, r)
	apply(t, r, "1", replica)
	eventually(t, "it is ready", func() bool { return statusOf(r, "r-a").Ready })
	failing.Store(true)
	eventually(t, "it is not", func() bool { return !statusOf(r, "r-a").Ready })
	if message := statusOf(r, "r-a").Message; message == nil || *message != "The readiness check fails: nothing answers" {
		t.Fatalf("message %v", message)
	}
}

func TestADocumentOnDiskRunsAtBoot(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	_ = r.Store.Save(Applied{Revision: "9", Document: v1.WorkloadsDesired{Replicas: []v1.Replica{testReplica("r-a")}}})
	runReconciler(t, r)
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
}

func TestTheAgentStoppingLeavesContainersRunning(t *testing.T) {
	fake := newFakeRuntime()
	r := newTestReconciler(t, fake)
	stop := runReconciler(t, r)
	apply(t, r, "1", testReplica("r-a"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	r.mu.Lock()
	supervised := r.supervisors["r-a"]
	r.mu.Unlock()
	stop()
	<-supervised.done
	container, ok := fake.container("r-a")
	if !ok || container.task != TaskRunning || slices.ContainsFunc(fake.called(), func(c string) bool {
		return strings.HasPrefix(c, "signal")
	}) {
		t.Fatalf("the Agent stopping touched its container: %v", fake.called())
	}
}

func TestExecuteKeepsTheDocumentAndRefusesAnInvalidOne(t *testing.T) {
	r := newTestReconciler(t, newFakeRuntime())
	revision := "3"
	outcome := r.Execute(context.Background(), v1.Work{Revision: &revision},
		&v1.WorkloadsDesired{Replicas: []v1.Replica{testReplica("r-a")}})
	if outcome.State != v1.ResultSucceeded || outcome.Output != "Workloads revision 3 applied: 1 Replicas, 0 Cron jobs." {
		t.Fatalf("outcome %+v", outcome)
	}
	if kept, err := r.Store.Load(); err != nil || kept.Revision != "3" {
		t.Fatalf("kept %+v %v", kept, err)
	}
	bad := testReplica("r-b")
	bad.Spec.Image = "nginx:latest"
	outcome = r.Execute(context.Background(), v1.Work{Revision: &revision},
		&v1.WorkloadsDesired{Replicas: []v1.Replica{bad}})
	if outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, "is not named by its digest") {
		t.Fatalf("outcome %+v", outcome)
	}
}

// poll checks condition every tick until it holds, and fails the test after within.
func poll(t *testing.T, within, tick time.Duration, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	ticker := time.NewTicker(tick)
	defer ticker.Stop()
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %s waiting until %s", within, what)
		}
		<-ticker.C
	}
}

// A control plane restored from an earlier point sends documents of a lower generation, or of the
// same generation with another revision, than the one the Server applied in the time it lost. The Server refuses them,
// keeps running the newer one, also after a restart, and takes the next generation the control plane sends once it
// caught up.
func TestExecuteRefusesADocumentOlderThanTheAppliedOne(t *testing.T) {
	r := newTestReconciler(t, newFakeRuntime())
	execute := func(r *Reconciler, revision string, generation int64, replicas ...v1.Replica) work.Outcome {
		return r.Execute(context.Background(), v1.Work{Revision: &revision},
			&v1.WorkloadsDesired{Generation: generation, Replicas: replicas})
	}
	if outcome := execute(r, "sha256:new", 120, testReplica("r-new")); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	for _, stale := range []struct {
		revision   string
		generation int64
	}{{"sha256:old", 100}, {"sha256:other", 120}, {"sha256:none", 0}} {
		outcome := execute(r, stale.revision, stale.generation, testReplica("r-old"))
		if outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, "older than the one this Server applied "+
			"(generation 120, revision sha256:new)") {
			t.Fatalf("generation %d: outcome %+v", stale.generation, outcome)
		}
	}
	if kept, err := r.Store.Load(); err != nil || kept.Revision != "sha256:new" || r.Generation() != 120 {
		t.Fatalf("kept %+v %v, generation %d", kept, err, r.Generation())
	}
	// The same document again, as a redelivery, is applied again.
	if outcome := execute(r, "sha256:new", 120, testReplica("r-new")); outcome.State != v1.ResultSucceeded {
		t.Fatalf("the same document again: %+v", outcome)
	}

	// A restarted Agent reads the applied document from disk before it takes another.
	restarted := newTestReconciler(t, newFakeRuntime())
	restarted.Store = r.Store
	if outcome := execute(restarted, "sha256:old", 100); outcome.State != v1.ResultFailed {
		t.Fatalf("after a restart: %+v", outcome)
	}
	if outcome := execute(restarted, "sha256:caught-up", 121); outcome.State != v1.ResultSucceeded ||
		restarted.Generation() != 121 {
		t.Fatalf("the caught-up control plane's document: %+v", outcome)
	}
}

// Every DNS query of a container asks for its Environment, so slow work must not hold it up.
func TestAnEnvironmentIsAnsweredDuringSlowWork(t *testing.T) {
	for name, slow := range map[string]struct {
		prepare func(t *testing.T, r *Reconciler, block func())
		run     func(r *Reconciler)
	}{
		"reading ports": {func(_ *testing.T, r *Reconciler, block func()) {
			r.Ports = func(int) []int { block(); return nil }
		}, func(r *Reconciler) { r.Status() }},
		"removing WAL spools": {func(t *testing.T, r *Reconciler, block func()) {
			r.WAL = &WALStreams{Spool: t.TempDir(), Now: func() time.Time { block(); return time.Now() }}
			segment := filepath.Join(r.WAL.Spool, "unused", "000000010000000000000003")
			if err := os.MkdirAll(filepath.Dir(segment), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(segment, nil, 0o600); err != nil {
				t.Fatal(err)
			}
		}, func(r *Reconciler) { r.sync(context.Background()) }},
	} {
		t.Run(name, func(t *testing.T) {
			r := newTestReconciler(t, newFakeRuntime())
			r.Every = time.Hour
			var armed atomic.Bool
			busy, release := make(chan struct{}), make(chan struct{})
			slow.prepare(t, r, func() {
				if armed.CompareAndSwap(true, false) {
					close(busy)
					<-release
				}
			})
			runReconciler(t, r)
			apply(t, r, "r1", testReplica("r-web"))
			eventually(t, "r-web runs with an address", func() bool { return statusOf(r, "r-web").Address != nil })
			address := netip.MustParseAddr(*statusOf(r, "r-web").Address)
			armed.Store(true)
			done := make(chan struct{})
			go func() { defer close(done); slow.run(r) }()
			<-busy
			answered := make(chan string, 1)
			go func() { environment, _ := r.EnvironmentOf(address); answered <- environment }()
			select {
			case environment := <-answered:
				if environment != "prod" {
					t.Errorf("the Environment of %s: %q", address, environment)
				}
			case <-time.After(5 * time.Second):
				t.Error("the Environment waited")
			}
			close(release)
			<-done
		})
	}
}

// A container finishes its work after its stop signal, and still reaches its database by name.
func TestAStoppingContainerKeepsItsAddressUntilItIsGone(t *testing.T) {
	run, stopped, changed := testReplica("r-web"), testReplica("r-web"), testReplica("r-web")
	stopped.State = v1.ReplicaStop
	changed.Spec.Image = "registry.example.com/app@sha256:" + strings.Repeat("b", 64)
	for name, step := range map[string]struct {
		next      [][]v1.Replica
		restarted bool
		phase     string
	}{
		"stopped":                             {[][]v1.Replica{{stopped}}, false, v1.PhaseStopped},
		"stopped as the Agent starts again":   {[][]v1.Replica{{stopped}}, true, v1.PhaseStopped},
		"replaced by another spec":            {[][]v1.Replica{{changed}}, false, v1.PhaseRunning},
		"run again before it stopped":         {[][]v1.Replica{{stopped}, {run}}, false, v1.PhaseRunning},
		"out of the document":                 {[][]v1.Replica{{}}, false, ""},
		"stopped, and out before it was gone": {[][]v1.Replica{{stopped}, {}}, false, ""},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fake := newFakeRuntime()
				fake.ignore = map[syscall.Signal]bool{syscall.SIGTERM: true}
				r := newTestReconciler(t, fake)
				end := runReconciler(t, r)
				apply(t, r, "r1", run)
				eventually(t, "r-web runs", func() bool { return phaseOf(r, "r-web") == v1.PhaseRunning })
				address := *statusOf(r, "r-web").Address
				if step.restarted {
					end()
					synctest.Wait()
					store := r.Store
					r = newTestReconciler(t, fake)
					r.Store = store
					runReconciler(t, r)
				}
				var pulling []*string
				fake.onPull = func() { pulling = append(pulling, statusOf(r, "r-web").Address) }
				for _, replicas := range step.next {
					apply(t, r, "r2", replicas...)
					synctest.Wait()
					if got := statusOf(r, "r-web").Address; len(replicas) > 0 && (got == nil || *got != address) {
						t.Fatalf("while it stops, its address is not %s", address)
					}
					if environment, ok := r.EnvironmentOf(netip.MustParseAddr(address)); !ok || environment != "prod" {
						t.Fatalf("while it stops, its Environment is %q", environment)
					}
				}
				eventually(t, "the container is gone", func() bool { return phaseOf(r, "r-web") == step.phase })
				synctest.Wait()
				if got := fake.count("signal r-web SIGTERM"); got != 1 {
					t.Fatalf("it was told to stop %d times", got)
				}
				if step.phase == v1.PhaseRunning {
					if len(pulling) != 1 || pulling[0] != nil {
						t.Fatal("the next container's image was pulled with the address of the one before")
					}
					return
				}
				eventually(t, "the address is nobody's", func() bool {
					_, ok := r.EnvironmentOf(netip.MustParseAddr(address))
					return !ok && statusOf(r, "r-web").Address == nil
				})
			})
		})
	}
}

// An App that connects to its database as it starts, on another Server, would find its packets dropped.
func TestAReplicaRunsOnceTheOtherServersLetItIn(t *testing.T) {
	stopped := testReplica("r-web")
	stopped.State = v1.ReplicaStop
	for name, step := range map[string]struct {
		next    []v1.Replica
		letIn   bool
		waits   time.Duration
		phase   string
		started int
	}{
		"let in":              {letIn: true, phase: v1.PhaseRunning, started: 1},
		"never let in":        {waits: admittedWithin, phase: v1.PhaseRunning, started: 1},
		"stopped meanwhile":   {next: []v1.Replica{stopped}, phase: v1.PhaseStopped},
		"out of the document": {next: []v1.Replica{}},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fake := newFakeRuntime()
				r := newTestReconciler(t, fake)
				waiting, admitted := make(chan string, 1), make(chan struct{})
				r.Admitted = func(ctx context.Context, address string) {
					waiting <- address
					select {
					case <-admitted:
					case <-ctx.Done():
					}
				}
				runReconciler(t, r)
				apply(t, r, "r1", testReplica("r-web"))
				address, from := <-waiting, time.Now()
				if told := statusOf(r, "r-web").Address; told == nil || *told != address || fake.count("start r-web") != 0 {
					t.Fatalf("while it waits it tells the address %v, and ran %d times", told, fake.count("start r-web"))
				}
				if step.next != nil {
					apply(t, r, "r2", step.next...)
				}
				if step.letIn {
					close(admitted)
				}
				reached := func() bool { return phaseOf(r, "r-web") == step.phase }
				poll(t, time.Minute, 5*time.Millisecond, "the Replica is "+step.phase, reached)
				if waited := time.Since(from); waited < step.waits || waited > step.waits+time.Second {
					t.Errorf("it waited %s", waited)
				}
				if got := fake.count("start r-web"); got != step.started {
					t.Errorf("its process ran %d times", got)
				}
			})
		})
	}
}

// The other Servers' document still names it there, also while the control plane is away.
func TestAReplicaKeepsItsAddressWhenItsServerRestarts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		fake := newFakeRuntime()
		r := newTestReconciler(t, fake)
		end := runReconciler(t, r)
		apply(t, r, "r1", testReplica("r-other"), testReplica("r-web"))
		runs := func() bool { return phaseOf(r, "r-web") == v1.PhaseRunning && phaseOf(r, "r-other") == v1.PhaseRunning }
		eventually(t, "both run", runs)
		address := *statusOf(r, "r-web").Address
		end()
		synctest.Wait()
		fake.reboot()
		store := r.Store
		r = newTestReconciler(t, fake)
		r.Store = store
		fake.onPull = func() {
			if got := statusOf(r, "r-web").Address; got == nil || *got != address {
				t.Errorf("before it starts again, its address is not %s", address)
			}
		}
		runReconciler(t, r)
		eventually(t, "both run again", runs)
		if got := *statusOf(r, "r-web").Address; got != address {
			t.Errorf("it runs at %s, not %s", got, address)
		}
	})
}

func TestASyncThatChangesNothingTellsNoChange(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newTestReconciler(t, newFakeRuntime())
		var changes atomic.Int32
		r.OnChange = func(string) { changes.Add(1) }
		runReconciler(t, r)
		replica := testReplica("r-web")
		apply(t, r, "r1", replica)
		eventually(t, "r-web runs", func() bool { return phaseOf(r, "r-web") == v1.PhaseRunning })
		synctest.Wait()
		before := changes.Load()
		for range 3 {
			r.sync(t.Context())
			synctest.Wait()
		}
		if got := changes.Load(); got != before {
			t.Fatalf("three quiet syncs told %d changes", got-before)
		}
		replica.Environment = "preview"
		apply(t, r, "r2", replica)
		synctest.Wait()
		if changes.Load() == before {
			t.Fatal("the move to another Environment was not told")
		}
	})
}
