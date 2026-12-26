package runtime

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// taskRecorder is the work runner: it holds what the tasks told it.
type taskRecorder struct {
	mu       sync.Mutex
	outcomes map[string]work.Outcome
	progress map[string]v1.TaskResult
	// fake records each write beside the runtime's own calls, so a test reads their order.
	fake *fakeRuntime
	// refuse is why the journal cannot be written; nil when it can.
	refuse error
}

func newTaskRecorder(fake *fakeRuntime) *taskRecorder {
	return &taskRecorder{outcomes: map[string]work.Outcome{}, progress: map[string]v1.TaskResult{}, fake: fake}
}

func (r *taskRecorder) write(step string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.refuse != nil {
		return r.refuse
	}
	if r.fake != nil {
		r.fake.mu.Lock()
		defer r.fake.mu.Unlock()
		r.fake.record("%s", step)
	}
	return nil
}

func (r *taskRecorder) Launching(string) error { return r.write("launching") }

func (r *taskRecorder) Ending(_ string, outcome work.Outcome) error {
	return r.write("ending " + outcome.State)
}

func (r *taskRecorder) Finish(id string, outcome work.Outcome) error {
	if err := r.write("finish"); err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.outcomes[id] = outcome
	return nil
}

func (r *taskRecorder) Progress(id string, data any) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.progress[id] = data.(v1.TaskResult)
	return nil
}

func (r *taskRecorder) outcome(id string) (work.Outcome, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	outcome, ok := r.outcomes[id]
	return outcome, ok
}

func (r *taskRecorder) address(id string) string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if address := r.progress[id].Address; address != nil {
		return *address
	}
	return ""
}

func newTestTasks(t *testing.T, fake *fakeRuntime) (*Tasks, *taskRecorder, context.Context) {
	t.Helper()
	recorder := newTaskRecorder(fake)
	tasks := &Tasks{Reconciler: newTestReconciler(t, fake), Items: recorder}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return tasks, recorder, ctx
}

func testTask(id string, timeoutSeconds int) v1.TaskRun {
	return v1.TaskRun{ID: id, App: "app-1", Environment: "prod", Priority: v1.PriorityProduction,
		Spec: v1.RuntimeSpec{Image: testImage, Command: &[]string{"sh", "-c", "migrate"}, StopSignal: new("SIGTERM"),
			GracePeriodSeconds: 1, Volumes: []v1.VolumeMount{}}, TimeoutSeconds: timeoutSeconds, Sidecars: []v1.TaskSidecar{},
		Role: v1.RoleTask}
}

const taskWork = "0a1b2c3d-0031-4000-8000-000000000031"

func startTask(t *testing.T, ctx context.Context, tasks *Tasks, workID string, run v1.TaskRun) work.Outcome {
	t.Helper()
	return tasks.Run(ctx, v1.Work{ID: workID, Kind: v1.KindTaskRun}, &run)
}

func waitOutcome(t *testing.T, recorder *taskRecorder, workID string) work.Outcome {
	t.Helper()
	eventually(t, "the task finishes its item", func() bool { _, ok := recorder.outcome(workID); return ok })
	outcome, _ := recorder.outcome(workID)
	return outcome
}

func waitRunning(t *testing.T, fake *fakeRuntime, recorder *taskRecorder, id, workID string) {
	t.Helper()
	eventually(t, "the task starts", func() bool {
		c, ok := fake.container(id)
		return ok && c.task == TaskRunning && recorder.address(workID) != ""
	})
}

func TestATaskIsHandedOverRunsWithItsLabelsAndSucceedsWithItsOutput(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	if outcome := startTask(t, ctx, tasks, taskWork, testTask("t1", 60)); outcome.State != v1.ResultRunning {
		t.Fatalf("not handed over: %+v", outcome)
	}
	waitRunning(t, fake, recorder, "t1", taskWork)
	c, _ := fake.container("t1")
	if c.labels[LabelTask] != "t1" || c.labels[LabelRole] != v1.RoleTask || c.labels[LabelWork] != taskWork ||
		c.labels[LabelReplica] != "" || c.labels[LabelDeadline] == "" || c.create.Priority != v1.PriorityProduction {
		t.Fatalf("labels %v", c.labels)
	}
	if environment, ok := tasks.EnvironmentOf(recorder.address(taskWork)); !ok || environment != "prod" {
		t.Fatalf("the resolver's Environment of the task: %q %v", environment, ok)
	}
	writeRun(t, tasks.Reconciler.Logs, "t1", time.Now(), "Running migrations...", "done")
	fake.exitTask("t1", 0, false)
	outcome := waitOutcome(t, recorder, taskWork)
	data := outcome.Data.(v1.TaskResult)
	if outcome.State != v1.ResultSucceeded || outcome.Error != "" || outcome.Output != "Running migrations...\ndone\n" ||
		data.ExitCode == nil || *data.ExitCode != 0 || data.Address == nil {
		t.Fatalf("%+v %+v", outcome, data)
	}
	if _, ok := fake.container("t1"); ok {
		t.Fatal("the container was kept")
	}
	if _, ok := tasks.EnvironmentOf(*data.Address); ok {
		t.Fatal("an ended task still resolves")
	}
	// The same task ID may run again once the first ended.
	const again = "0a1b2c3d-0033-4000-8000-000000000033"
	if outcome := startTask(t, ctx, tasks, again, testTask("t1", 60)); outcome.State != v1.ResultRunning {
		t.Fatalf("%+v", outcome)
	}
	// It ends before the test's directories go.
	waitRunning(t, fake, recorder, "t1", again)
	fake.exitTask("t1", 0, false)
	waitOutcome(t, recorder, again)
}

// The backup runner's task is a backup in the Traffic rules from its first packet: it reaches the resolver, the internet
// (its storage) and its database, which a database's own rules, outbound DENY_ALL, never let a task reach.
func TestABackupsTaskRunsAsABackup(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	backup := testTask("t1", 60)
	backup.Role = v1.RoleBackup
	if outcome := startTask(t, ctx, tasks, taskWork, backup); outcome.State != v1.ResultRunning {
		t.Fatalf("not handed over: %+v", outcome)
	}
	waitRunning(t, fake, recorder, "t1", taskWork)
	if c, _ := fake.container("t1"); c.labels[LabelRole] != v1.RoleBackup {
		t.Fatalf("labels %v", c.labels)
	}
	fake.exitTask("t1", 0, false)
	waitOutcome(t, recorder, taskWork)
}

func TestATaskThatFailsSaysHowItEnded(t *testing.T) {
	for name, tc := range map[string]struct {
		code int
		oom  bool
		want string
	}{
		"exit": {3, false, "The command exited with code 3."},
		"oom":  {137, true, "The kernel killed the task for memory (exit code 137)."},
	} {
		t.Run(name, func(t *testing.T) {
			fake := newFakeRuntime()
			tasks, recorder, ctx := newTestTasks(t, fake)
			startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
			waitRunning(t, fake, recorder, "t1", taskWork)
			fake.exitTask("t1", tc.code, tc.oom)
			outcome := waitOutcome(t, recorder, taskWork)
			data := outcome.Data.(v1.TaskResult)
			if outcome.State != v1.ResultFailed || outcome.Error != tc.want || *data.ExitCode != tc.code ||
				data.OOMKilled != tc.oom {
				t.Fatalf("%+v %+v", outcome, data)
			}
		})
	}
}

func TestATaskPastItsTimeoutIsStopped(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	startTask(t, ctx, tasks, taskWork, testTask("t1", 1))
	outcome := waitOutcome(t, recorder, taskWork)
	data := outcome.Data.(v1.TaskResult)
	if outcome.State != v1.ResultFailed || !data.TimedOut || outcome.Error != "The task ran past its 1 second and was stopped." ||
		fake.count("signal t1 SIGTERM") != 1 || *data.ExitCode != 128+int(syscall.SIGTERM) {
		t.Fatalf("%+v %+v %v", outcome, data, fake.called())
	}
}

func TestATasksTimeoutStartsOnceItsImageIsPresent(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	began := time.Now()
	var pulling atomic.Int64
	tasks.Reconciler.Now = func() time.Time { return began.Add(time.Duration(pulling.Load())) }
	fake.onPull = func() { pulling.Add(int64(time.Hour)) }
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitRunning(t, fake, recorder, "t1", taskWork)
	c, _ := fake.container("t1")
	if want := began.Add(time.Hour + time.Minute).UTC().Format(time.RFC3339); c.labels[LabelDeadline] != want {
		t.Fatalf("the deadline is %s, want %s: an hour's pull took none of the minute", c.labels[LabelDeadline], want)
	}
	fake.exitTask("t1", 0, false)
	if outcome := waitOutcome(t, recorder, taskWork); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
}

func TestATaskIgnoringItsStopSignalIsKilledAfterItsGrace(t *testing.T) {
	fake := newFakeRuntime()
	fake.ignore[syscall.SIGTERM] = true
	tasks, recorder, ctx := newTestTasks(t, fake)
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitRunning(t, fake, recorder, "t1", taskWork)
	if outcome := tasks.Cancel(ctx, v1.Work{}, &v1.TaskCancel{ID: "t1"}); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	outcome := waitOutcome(t, recorder, taskWork)
	data := outcome.Data.(v1.TaskResult)
	if outcome.Error != "The task was cancelled." || !data.Cancelled || fake.count("signal t1 SIGKILL") != 1 {
		t.Fatalf("%+v %+v %v", outcome, data, fake.called())
	}
	// Cancelling an ended or unknown task is no error.
	for _, id := range []string{"t1", "t-unknown"} {
		if outcome := tasks.Cancel(ctx, v1.Work{}, &v1.TaskCancel{ID: id}); outcome.State != v1.ResultSucceeded {
			t.Fatalf("%s: %+v", id, outcome)
		}
	}
}

func TestATaskCancelledWhileItsImageIsPulledNeverStarts(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, _ := newTestTasks(t, fake)
	// The task's context is already over when it pulls, as a cancel during a long pull leaves it.
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	current, err := tasks.add(ctx, taskWork, testTask("t1", 60), "", tasks.itemSteps(taskWork))
	if err != nil {
		t.Fatal(err)
	}
	tasks.Cancel(ctx, v1.Work{}, &v1.TaskCancel{ID: "t1"})
	tasks.start(current)
	outcome := waitOutcome(t, recorder, taskWork)
	if data := outcome.Data.(v1.TaskResult); !data.Cancelled || data.ExitCode != nil || fake.count("start t1") != 0 {
		t.Fatalf("%+v %v", outcome, fake.called())
	}
}

func TestATaskThatExitedBeforeItsCancelKeepsItsOwnEnd(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	current, err := tasks.add(ctx, taskWork, testTask("t1", 60), "", tasks.itemSteps(taskWork))
	if err != nil {
		t.Fatal(err)
	}
	deadline, err := tasks.create(current)
	if err != nil {
		t.Fatal(err)
	}
	// Both are there before the watch looks: the exit, and a cancel that came a moment later.
	exits := make(chan Exit, 1)
	exits <- Exit{Code: 0}
	fake.mu.Lock()
	fake.waits = exits
	fake.mu.Unlock()
	tasks.Cancel(ctx, v1.Work{}, &v1.TaskCancel{ID: "t1"})
	tasks.watch(current, deadline)
	outcome := waitOutcome(t, recorder, taskWork)
	if data := outcome.Data.(v1.TaskResult); outcome.State != v1.ResultSucceeded || data.Cancelled ||
		fake.count("signal t1 SIGTERM") != 0 {
		t.Fatalf("%+v %v", outcome, fake.called())
	}
}

func TestATaskWhoseImageCannotBePulledFails(t *testing.T) {
	fake := newFakeRuntime()
	fake.pullErr = context.DeadlineExceeded
	tasks, recorder, ctx := newTestTasks(t, fake)
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	outcome := waitOutcome(t, recorder, taskWork)
	data := outcome.Data.(v1.TaskResult)
	if outcome.State != v1.ResultFailed || data.ExitCode != nil ||
		outcome.Error != "The image "+testImage+" could not be pulled: context deadline exceeded" {
		t.Fatalf("%+v %+v", outcome, data)
	}
	if fake.count("create t1") != 0 {
		t.Fatal("made a container without its image")
	}
}

func TestATaskTheAgentCannotRunAsWrittenIsRefused(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	withCheck := testTask("t1", 60)
	withCheck.Spec.Readiness = &v1.Probe{TCP: &v1.TCPProbe{Port: 80}, PeriodSeconds: 1, TimeoutSeconds: 1,
		FailureThreshold: 1, SuccessThreshold: 1}
	build := testTask("t1", 60)
	build.Priority = v1.PriorityBuild
	byTag := testTask("t1", 60)
	byTag.Spec.Image = "nginx:latest"
	pooler := testTask("t1", 60)
	pooler.Role = v1.RolePooler
	for name, run := range map[string]v1.TaskRun{"check": withCheck, "build": build, "tag": byTag, "role": pooler,
		"no role": {ID: "t1", App: "app-1", Environment: "prod", Priority: v1.PriorityProduction, TimeoutSeconds: 60,
			Spec: testTask("t1", 60).Spec},
		"timeout": testTask("t1", 0), "long": testTask("t1", maxTaskSeconds+1), "id": testTask("T_1", 60)} {
		if outcome := startTask(t, ctx, tasks, taskWork, run); outcome.State != v1.ResultFailed || outcome.Error == "" {
			t.Errorf("%s: %+v", name, outcome)
		}
	}
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitRunning(t, fake, recorder, "t1", taskWork)
	if outcome := startTask(t, ctx, tasks, "0a1b2c3d-0033-4000-8000-000000000033", testTask("t1", 60)); outcome.State != v1.ResultFailed {
		t.Fatalf("ran one task twice at once: %+v", outcome)
	}
}

// A PostgreSQL upgrade's task binds the clone of the database's volume and mounts both majors' images
// under one root: the old major's base for its binaries, and each extension built for each major.
func TestATaskBindsItsVolumeAndMountsItsImages(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	volumes, views, host := newFakeVolumes(), newFakeViews(), newFakeMountHost()
	tasks.Reconciler.Volumes, tasks.Reconciler.Views, tasks.Reconciler.MountHost = volumes, views, host
	tasks.Reconciler.ImageMountsDirectory = "/run/images"
	upgrade := testTask("upgrade-1", 60)
	upgrade.Spec.User = &v1.ContainerUser{UID: 70, GID: 70}
	upgrade.Spec.Volumes = []v1.VolumeMount{{Volume: "vol-clone", Path: "/var/lib/fp-postgres"}}
	upgrade.Spec.ImageMounts = &v1.ImageMounts{Root: "/opt/fastploy/extensions", Images: []v1.ImageMount{
		{Name: "postgres-18", Image: testImage}, {Name: "18-vector", Image: vectorImage}, vector}}
	if outcome := startTask(t, ctx, tasks, taskWork, upgrade); outcome.State != v1.ResultRunning {
		t.Fatalf("not handed over: %+v", outcome)
	}
	waitRunning(t, fake, recorder, "upgrade-1", taskWork)
	container, _ := fake.container("upgrade-1")
	want := []Mount{{Source: "/run/fastploy/volumes/vol-clone", Destination: "/var/lib/fp-postgres", Volume: true},
		{Source: "/run/images/upgrade-1", Destination: "/opt/fastploy/extensions", Images: true}}
	if !slices.Equal(container.create.Mounts, want) {
		t.Fatalf("mounts %+v", container.create.Mounts)
	}
	if got := strings.Join(host.took(), ", "); got != "share /run/images/upgrade-1, "+
		"mount /run/images/upgrade-1/postgres-18, mount /run/images/upgrade-1/18-vector, "+
		"mount /run/images/upgrade-1/vector" {
		t.Fatalf("host %s", got)
	}
	fake.exitTask("upgrade-1", 0, false)
	if outcome := waitOutcome(t, recorder, taskWork); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	// The task's container went, and its images and its volume with it.
	eventually(t, "the task's mounts are released", func() bool {
		host.mu.Lock()
		defer host.mu.Unlock()
		return len(host.mounts) == 0
	})
	if got := strings.Join(volumes.took(), ", "); got != "mount vol-clone, unmount vol-clone" {
		t.Fatalf("volumes %s", got)
	}
}

func heldEntry(workID string, run v1.TaskRun) work.Entry {
	payload, _ := v1.Encode(run)
	return work.Entry{Work: v1.Work{ID: workID, Kind: v1.KindTaskRun, Payload: payload,
		Deadline: time.Now().Add(time.Hour)}, Attempt: 1, State: v1.ResultRunning, Started: true}
}

func TestARestartedAgentAdoptsItsTasks(t *testing.T) {
	const (
		runningWork = "0a1b2c3d-0041-4000-8000-000000000041"
		stoppedWork = "0a1b2c3d-0042-4000-8000-000000000042"
		missingWork = "0a1b2c3d-0043-4000-8000-000000000043"
	)
	fake := newFakeRuntime()
	labels := func(id, workID string) map[string]string {
		return map[string]string{LabelTask: id, LabelWork: workID, LabelApp: "app-1", LabelEnvironment: "prod",
			LabelRole: v1.RoleTask, LabelAddress: "10.42.0.9",
			LabelDeadline: time.Now().Add(time.Hour).UTC().Format(time.RFC3339)}
	}
	fake.adopt("t-running", labels("t-running", runningWork), TaskRunning)
	fake.adopt("t-stopped", labels("t-stopped", stoppedWork), TaskStopped)
	tasks, recorder, ctx := newTestTasks(t, fake)
	tasks.Resume(ctx, []work.Entry{heldEntry(runningWork, testTask("t-running", 60)),
		heldEntry(stoppedWork, testTask("t-stopped", 60)), heldEntry(missingWork, testTask("t-missing", 60)),
		// One that never started is the runner's to run again; a finished one is left alone.
		{Work: v1.Work{ID: "0a1b2c3d-0044-4000-8000-000000000044", Kind: v1.KindTaskRun}, State: v1.ResultRunning}})

	stopped := waitOutcome(t, recorder, stoppedWork)
	if data := stopped.Data.(v1.TaskResult); stopped.State != v1.ResultFailed || *data.ExitCode != 1 ||
		*data.Address != "10.42.0.9" {
		t.Fatalf("the stopped task: %+v", stopped)
	}
	waitRunning(t, fake, recorder, "t-missing", missingWork)
	if fake.count("create t-missing") != 1 || fake.count("create t-running") != 0 {
		t.Fatalf("%v", fake.called())
	}
	if _, ok := recorder.outcome(runningWork); ok {
		t.Fatal("an adopted running task finished")
	}
	fake.exitTask("t-running", 0, false)
	if outcome := waitOutcome(t, recorder, runningWork); outcome.State != v1.ResultSucceeded {
		t.Fatalf("the adopted task: %+v", outcome)
	}
}

func TestTheAgentStoppingLeavesATaskRunning(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, _ := newTestTasks(t, fake)
	ctx, stop := context.WithCancel(context.Background())
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitRunning(t, fake, recorder, "t1", taskWork)
	stop()
	if c, ok := fake.container("t1"); !ok || c.task != TaskRunning || fake.count("signal t1 SIGTERM") != 0 {
		t.Fatalf("the Agent stopping stopped the task: %v", fake.called())
	}
	if _, ok := recorder.outcome(taskWork); ok {
		t.Fatal("the Agent stopping finished the task's item")
	}
}

func TestPruningKeepsTheBundlesOfRunningTasks(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	const hash = "5c1e0a9b7d3f2e4a6b8c0d1e2f3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c"
	artifacts := &Artifacts{Directory: t.TempDir()}
	if err := os.WriteFile(artifacts.path(hash), []byte("sealed"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := tasks.Reconciler
	r.Artifacts, r.KeepSealed = artifacts, tasks.Sealed
	run := testTask("t1", 60)
	run.Spec.Sealed = new(hash)
	current, err := tasks.add(ctx, taskWork, run, "", tasks.itemSteps(taskWork))
	if err != nil {
		t.Fatal(err)
	}
	revision := "1"
	execute := func() {
		if outcome := r.Execute(ctx, v1.Work{Revision: &revision}, &v1.WorkloadsDesired{}); outcome.State != v1.ResultSucceeded {
			t.Fatalf("%+v", outcome)
		}
	}
	execute()
	if !artifacts.Has(hash) {
		t.Fatal("a running task's bundle was pruned")
	}
	tasks.finish(current, work.Outcome{State: v1.ResultSucceeded})
	waitOutcome(t, recorder, taskWork)
	execute()
	if artifacts.Has(hash) {
		t.Fatal("an ended task's bundle was kept")
	}
}

func TestATaskLogsStreamFollowsUntilTheTaskEnded(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	server := httptest.NewServer(&Streams{Reconciler: tasks.Reconciler, Tasks: tasks})
	t.Cleanup(server.Close)
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitRunning(t, fake, recorder, "t1", taskWork)
	writeRun(t, tasks.Reconciler.Logs, "t1", time.Now(), "one")
	if code, _ := get(t, server.URL+Prefix+"tasks/t-zz/logs?environment=prod"); code != http.StatusNotFound {
		t.Fatalf("an unknown task: %d", code)
	}
	if code, _ := get(t, server.URL+Prefix+"tasks/t1/logs?environment=staging"); code != http.StatusForbidden {
		t.Fatalf("another Environment: %d", code)
	}
	if code, _ := get(t, server.URL+Prefix+"tasks/t1/exec?environment=prod"); code != http.StatusNotFound {
		t.Fatalf("exec in a task: %d", code)
	}
	followed := make(chan string, 1)
	go func() {
		_, body := get(t, server.URL+Prefix+"tasks/t1/logs?environment=prod&follow=1")
		followed <- body
	}()
	fake.exitTask("t1", 0, false)
	waitOutcome(t, recorder, taskWork)
	body := <-followed
	if !strings.Contains(body, `"log":"one"`) {
		t.Fatalf("%s", body)
	}

	// Another Agent still serves the ended task's log, until a day after it ended.
	later := &Tasks{Reconciler: tasks.Reconciler}
	other := httptest.NewServer(&Streams{Reconciler: tasks.Reconciler, Tasks: later})
	t.Cleanup(other.Close)
	if code, body := get(t, other.URL+Prefix+"tasks/t1/logs?environment=prod&follow=1"); code != 200 ||
		!strings.Contains(body, `"log":"one"`) {
		t.Fatalf("%d %s", code, body)
	}
	later.Reconciler.Now = func() time.Time { return time.Now().Add(taskLogsKept + time.Minute) }
	later.prune()
	if _, err := os.Stat(filepath.Join(tasks.Reconciler.Logs.Directory, "t1")); !os.IsNotExist(err) {
		t.Fatalf("the ended task's logs were kept: %v", err)
	}
}

const sidecarImage = "docker.io/library/postgres@sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e"

// withDatabase is a task with a throwaway database beside it, as a Test restore runs.
func withDatabase(run v1.TaskRun) v1.TaskRun {
	run.Sidecars = []v1.TaskSidecar{{Name: "database", Spec: v1.RuntimeSpec{Image: sidecarImage,
		Volumes: []v1.VolumeMount{}}}}
	return run
}

func TestATaskStartsItsSidecarsInItsNetworkNamespaceAndRemovesThemWhenItEnds(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	if outcome := startTask(t, ctx, tasks, taskWork, withDatabase(testTask("t1", 60))); outcome.State != v1.ResultRunning {
		t.Fatalf("not handed over: %+v", outcome)
	}
	waitRunning(t, fake, recorder, "t1", taskWork)
	eventually(t, "the sidecar runs", func() bool {
		c, ok := fake.container("t1-database")
		return ok && c.task == TaskRunning
	})
	task, _ := fake.container("t1")
	sidecar, _ := fake.container("t1-database")
	if sidecar.create.JoinNetwork != fmt.Sprintf("/proc/%d/ns/net", task.pid) {
		t.Fatalf("the sidecar's network namespace %q, the task's pid %d", sidecar.create.JoinNetwork, task.pid)
	}
	if sidecar.labels[LabelSidecar] != "t1" || sidecar.labels[LabelTask] != "" || sidecar.labels[LabelNetwork] != NetworkJoined ||
		sidecar.labels[LabelAddress] != "" || sidecar.labels[LabelWork] != taskWork {
		t.Fatalf("the sidecar's labels %v", sidecar.labels)
	}
	calls := fake.called()
	pulled := slices.Index(calls, "pull "+sidecarImage)
	if pulled < 0 || pulled > slices.Index(calls, "start t1") {
		t.Fatalf("the sidecar's image was not pulled before the task started: %v", calls)
	}
	fake.exitTask("t1", 0, false)
	if outcome := waitOutcome(t, recorder, taskWork); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	if _, ok := fake.container("t1-database"); ok {
		t.Fatal("the sidecar outlived its task")
	}
}

func TestATaskAndItsSidecarShareAVolumeThatGoesWithBoth(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, ctx := newTestTasks(t, fake)
	volumes := newFakeVolumes()
	tasks.Reconciler.Volumes = volumes
	run := withDatabase(testTask("t1", 60))
	run.Spec.Volumes = []v1.VolumeMount{{Volume: "vol-test", Path: "/fastploy/volume", ReadOnly: true}}
	run.Sidecars[0].Spec.Volumes = []v1.VolumeMount{{Volume: "vol-test", Path: "/var/lib/postgresql"}}
	startTask(t, ctx, tasks, taskWork, run)
	waitRunning(t, fake, recorder, "t1", taskWork)
	eventually(t, "the sidecar runs", func() bool {
		c, ok := fake.container("t1-database")
		return ok && c.task == TaskRunning
	})
	for id, want := range map[string]Mount{
		"t1":          {Source: "/run/fastploy/volumes/vol-test", Destination: "/fastploy/volume", Volume: true, ReadOnly: true},
		"t1-database": {Source: "/run/fastploy/volumes/vol-test", Destination: "/var/lib/postgresql", Volume: true},
	} {
		if c, _ := fake.container(id); !slices.Contains(c.create.Mounts, want) {
			t.Errorf("%s mounts %v, want %v", id, c.create.Mounts, want)
		}
	}
	fake.exitTask("t1", 0, false)
	if outcome := waitOutcome(t, recorder, taskWork); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	took := volumes.took()
	if unmounts := strings.Count(strings.Join(took, ", "), "unmount vol-test"); unmounts != 1 ||
		took[len(took)-1] != "unmount vol-test" {
		t.Fatalf("volumes %v", took)
	}
}

func TestATaskWhoseSidecarCannotStartFailsAndLeavesNothing(t *testing.T) {
	fake := newFakeRuntime()
	fake.failPulls = map[string]bool{sidecarImage: true}
	tasks, recorder, ctx := newTestTasks(t, fake)
	startTask(t, ctx, tasks, taskWork, withDatabase(testTask("t1", 60)))
	outcome := waitOutcome(t, recorder, taskWork)
	if outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, sidecarImage) {
		t.Fatalf("%+v", outcome)
	}
	if fake.count("create t1") != 0 {
		t.Fatalf("the task started without its sidecar's image: %v", fake.called())
	}
}

func TestATasksSidecarsAreCheckedAsWritten(t *testing.T) {
	fake := newFakeRuntime()
	tasks, _, ctx := newTestTasks(t, fake)
	twice := withDatabase(testTask("t1", 60))
	twice.Sidecars = append(twice.Sidecars, twice.Sidecars[0])
	badName := withDatabase(testTask("t1", 60))
	badName.Sidecars[0].Name = "Database"
	saved := "vol-data.saved"
	withSnapshot := withDatabase(testTask("t1", 60))
	withSnapshot.Sidecars[0].Spec.Volumes = []v1.VolumeMount{{Volume: "vol-data", Path: "/data", Snapshot: &saved}}
	withCheck := withDatabase(testTask("t1", 60))
	withCheck.Sidecars[0].Spec.Startup = &v1.Probe{TCP: &v1.TCPProbe{Port: 5432}, PeriodSeconds: 1, TimeoutSeconds: 1,
		FailureThreshold: 1, SuccessThreshold: 1}
	byTag := withDatabase(testTask("t1", 60))
	byTag.Sidecars[0].Spec.Image = "postgres:19"
	many := testTask("t1", 60)
	for i := range maxSidecars + 1 {
		many.Sidecars = append(many.Sidecars, v1.TaskSidecar{Name: fmt.Sprintf("s%d", i),
			Spec: v1.RuntimeSpec{Image: sidecarImage}})
	}
	for name, run := range map[string]v1.TaskRun{"twice": twice, "name": badName, "snapshot": withSnapshot,
		"check": withCheck, "tag": byTag, "many": many} {
		if outcome := startTask(t, ctx, tasks, taskWork, run); outcome.State != v1.ResultFailed || outcome.Error == "" {
			t.Errorf("%s: %+v", name, outcome)
		}
	}
}

func TestARestartedAgentStartsTheSidecarsOfAnAdoptedTaskOnce(t *testing.T) {
	const (
		withSidecarWork    = "0a1b2c3d-0051-4000-8000-000000000051"
		missingSidecarWork = "0a1b2c3d-0052-4000-8000-000000000052"
	)
	fake := newFakeRuntime()
	labels := func(id, workID string) map[string]string {
		return map[string]string{LabelTask: id, LabelWork: workID, LabelApp: "app-1", LabelEnvironment: "prod",
			LabelRole: v1.RoleTask, LabelAddress: "10.42.0.9",
			LabelDeadline: time.Now().Add(time.Hour).UTC().Format(time.RFC3339)}
	}
	fake.adopt("t-kept", labels("t-kept", withSidecarWork), TaskRunning)
	fake.adopt("t-kept-database", map[string]string{LabelSidecar: "t-kept", LabelNetwork: NetworkJoined}, TaskRunning)
	fake.adopt("t-lost", labels("t-lost", missingSidecarWork), TaskRunning)
	tasks, recorder, ctx := newTestTasks(t, fake)
	tasks.Resume(ctx, []work.Entry{heldEntry(withSidecarWork, withDatabase(testTask("t-kept", 60))),
		heldEntry(missingSidecarWork, withDatabase(testTask("t-lost", 60)))})
	eventually(t, "the lost sidecar runs again", func() bool {
		c, ok := fake.container("t-lost-database")
		return ok && c.task == TaskRunning
	})
	lost, _ := fake.container("t-lost")
	if sidecar, _ := fake.container("t-lost-database"); sidecar.create.JoinNetwork != fmt.Sprintf("/proc/%d/ns/net", lost.pid) {
		t.Fatalf("the sidecar joined %q", sidecar.create.JoinNetwork)
	}
	if fake.count("create t-kept-database") != 0 {
		t.Fatalf("a running sidecar was made again: %v", fake.called())
	}
	fake.exitTask("t-kept", 0, false)
	fake.exitTask("t-lost", 0, false)
	waitOutcome(t, recorder, withSidecarWork)
	waitOutcome(t, recorder, missingSidecarWork)
	for _, id := range []string{"t-kept-database", "t-lost-database"} {
		if _, ok := fake.container(id); ok {
			t.Fatalf("%s outlived its task", id)
		}
	}
}

func TestPruningKeepsTheBundlesOfARunningTasksSidecars(t *testing.T) {
	fake := newFakeRuntime()
	tasks, _, ctx := newTestTasks(t, fake)
	const own, sidecars = "5c1e0a9b7d3f2e4a6b8c0d1e2f3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c",
		"6d2f1b0c8e4a3f5b7c9d1e2f3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6"
	run := withDatabase(testTask("t1", 60))
	run.Spec.Sealed = new(own)
	run.Sidecars[0].Spec.Sealed = new(sidecars)
	if _, err := tasks.add(ctx, taskWork, run, "", steps{}); err != nil {
		t.Fatal(err)
	}
	if kept := tasks.Sealed(); !slices.Equal(slices.Sorted(slices.Values(kept)), []string{own, sidecars}) {
		t.Fatalf("kept %v", kept)
	}
}

// heldTasks are tasks whose wait for the other Servers ends with admitted, or with its context.
func heldTasks(t *testing.T, fake *fakeRuntime) (tasks *Tasks, recorder *taskRecorder, admitted chan struct{}) {
	tasks, recorder, _ = newTestTasks(t, fake)
	admitted = make(chan struct{})
	tasks.Reconciler.Admitted = func(ctx context.Context, _ string) {
		select {
		case <-admitted:
		case <-ctx.Done():
		}
	}
	return tasks, recorder, admitted
}

func waitHeld(t *testing.T, fake *fakeRuntime, recorder *taskRecorder) {
	t.Helper()
	eventually(t, "the task tells its address", func() bool { return recorder.address(taskWork) != "" })
	if fake.count("start t1") != 0 {
		t.Fatal("the task's process ran before the other Servers let it in")
	}
}

func TestATaskRunsOnceTheOtherServersLetItIn(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, admitted := heldTasks(t, fake)
	startTask(t, t.Context(), tasks, taskWork, testTask("t1", 60))
	waitHeld(t, fake, recorder)
	close(admitted)
	waitRunning(t, fake, recorder, "t1", taskWork)
}

func TestATaskCancelledWhileItWaitsForTheOtherServersNeverRuns(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, _ := heldTasks(t, fake)
	startTask(t, t.Context(), tasks, taskWork, testTask("t1", 60))
	waitHeld(t, fake, recorder)
	tasks.Cancel(t.Context(), v1.Work{}, &v1.TaskCancel{ID: "t1"})
	outcome := waitOutcome(t, recorder, taskWork)
	if data := outcome.Data.(v1.TaskResult); !data.Cancelled || fake.count("start t1") != 0 {
		t.Fatalf("%+v %v", outcome, fake.called())
	}
}

func TestTheAgentStoppingStartsATaskThatWaitsForTheOtherServers(t *testing.T) {
	fake := newFakeRuntime()
	tasks, recorder, _ := heldTasks(t, fake)
	ctx, stop := context.WithCancel(t.Context())
	startTask(t, ctx, tasks, taskWork, testTask("t1", 60))
	waitHeld(t, fake, recorder)
	stop()
	tasks.Wait()
	if c, ok := fake.container("t1"); !ok || c.task != TaskRunning {
		t.Fatalf("the next Agent finds no running task: %v", fake.called())
	}
}

func TestATaskTheOtherServersNeverLetInRunsAnywayWithItsWholeTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		fake := newFakeRuntime()
		tasks, recorder, _ := heldTasks(t, fake)
		from := time.Now()
		startTask(t, t.Context(), tasks, taskWork, testTask("t1", 60))
		tasks.Wait()
		outcome := waitOutcome(t, recorder, taskWork)
		if data := outcome.Data.(v1.TaskResult); !data.TimedOut || time.Since(from) < admittedWithin+time.Minute {
			t.Fatalf("%+v after %s", outcome, time.Since(from))
		}
	})
}
