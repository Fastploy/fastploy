//go:build integration

package runtime

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	containerd "github.com/containerd/containerd/v2/client"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// One-shot tasks on real containerd: the exit code, the output and the timeout.
func TestARealTaskRunsOnceWithItsExitCodeOutputAndTimeout(t *testing.T) {
	for name, tc := range map[string]struct {
		script  string
		timeout int
		state   string
		code    int
		output  string
		error   string
	}{
		"succeeds": {"echo migrated; echo to stderr >&2", 60, v1.ResultSucceeded, 0, "migrated\nto stderr\n", ""},
		"fails":    {"echo almost; exit 3", 60, v1.ResultFailed, 3, "almost\n", "The command exited with code 3."},
		// sleep is the container's PID 1, which ignores SIGTERM, so the kill after the grace period ends it.
		"timeout": {"echo waiting; exec sleep 600", 2, v1.ResultFailed, 137, "waiting\n",
			"The task ran past its 2 seconds and was stopped."},
	} {
		t.Run(name, func(t *testing.T) {
			recorder := newTaskRecorder(nil)
			tasks := &Tasks{Reconciler: realReconciler(t, Store{Directory: t.TempDir()}), Items: recorder}
			ctx, cancel := context.WithCancel(context.Background())
			t.Cleanup(cancel)
			run := testTask("t-integration-"+name, tc.timeout)
			run.Spec.Image, run.Spec.Command = busybox, &[]string{"sh", "-c", tc.script}
			if outcome := startTask(t, ctx, tasks, taskWork, run); outcome.State != v1.ResultRunning {
				t.Fatalf("%+v", outcome)
			}
			outcome := waitOutcomeWithin(t, recorder, taskWork)
			data := outcome.Data.(v1.TaskResult)
			if outcome.State != tc.state || data.ExitCode == nil || *data.ExitCode != tc.code ||
				outcome.Error != tc.error {
				t.Fatalf("%+v %+v", outcome, data)
			}
			for _, line := range strings.Split(strings.TrimSpace(tc.output), "\n") {
				if !strings.Contains(outcome.Output, line) {
					t.Fatalf("the output %q lacks %q", outcome.Output, line)
				}
			}
			if containers, _ := integrationRuntime.List(ctx); len(containers) != 0 {
				for _, container := range containers {
					if container.ID == run.ID {
						t.Fatal("the task's container was kept")
					}
				}
			}
		})
	}
}

// A Server's restart ends every process and keeps every container. The task that ran is reported lost, and its command
// does not run a second time.
func TestARealTaskWhoseProcessIsGoneIsReportedLostAndNotRunAgain(t *testing.T) {
	reconciler := realReconciler(t, Store{Directory: t.TempDir()})
	recorder := newTaskRecorder(nil)
	first := &Tasks{Reconciler: reconciler, Items: recorder}
	ctx, stop := context.WithCancel(context.Background())
	run := testTask("t-integration-lost", 600)
	run.Spec.Image, run.Spec.Command = busybox, &[]string{"sh", "-c", "echo migrating; exec sleep 600"}
	if outcome := startTask(t, ctx, first, taskWork, run); outcome.State != v1.ResultRunning {
		t.Fatalf("%+v", outcome)
	}
	t.Cleanup(func() { _ = reconciler.Logs.Remove(run.ID) })
	lines := func() int { return len(read(t, reconciler.Logs, run.ID, LogQuery{Tail: -1})) }
	within(t, 3*time.Minute, "the task runs", func() bool { return lines() == 1 })
	stop()
	first.Wait()
	endProcess(t, run.ID)

	recorder = newTaskRecorder(nil)
	second := &Tasks{Reconciler: reconciler, Items: recorder}
	ctx, stop = context.WithCancel(context.Background())
	t.Cleanup(stop)
	second.Resume(ctx, []work.Entry{launchedEntry(run)})
	outcome := waitOutcomeWithin(t, recorder, taskWork)
	if data := outcome.Data.(v1.TaskResult); outcome.State != v1.ResultFailed || !data.Lost || data.ExitCode != nil {
		t.Fatalf("%+v %+v", outcome, data)
	}
	if lines() != 1 {
		t.Fatal("the command ran again")
	}
	containers, err := integrationRuntime.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if slices.ContainsFunc(containers, func(container Container) bool { return container.ID == run.ID }) {
		t.Fatal("the task's container was kept")
	}
}

// endProcess kills a container's process and deletes its containerd task, which a Server's restart leaves none of.
func endProcess(t *testing.T, id string) {
	t.Helper()
	ctx := context.Background()
	task, err := integrationRuntime.task(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := task.Delete(ctx, containerd.WithProcessKill); err != nil {
		t.Fatal(err)
	}
}

// waitOutcomeWithin waits for a real task, which pulls its image first.
func waitOutcomeWithin(t *testing.T, recorder *taskRecorder, workID string) work.Outcome {
	t.Helper()
	poll(t, 3*time.Minute, 50*time.Millisecond, "the task finishes its item", func() bool {
		_, ok := recorder.outcome(workID)
		return ok
	})
	outcome, _ := recorder.outcome(workID)
	return outcome
}

// A task's sidecar on real containerd: it shares the task's network namespace, so the task reaches it on
// 127.0.0.1 as a Test restore's runner reaches its throwaway database, and goes when the task ends.
func TestARealTaskReachesItsSidecarOnLoopbackAndTheSidecarGoesWithIt(t *testing.T) {
	recorder := newTaskRecorder(nil)
	tasks := &Tasks{Reconciler: realReconciler(t, Store{Directory: t.TempDir()}), Items: recorder}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	run := testTask("t-integration-sidecar", 120)
	run.Spec.Image = busybox
	run.Spec.Command = &[]string{"sh", "-c",
		"for i in $(seq 1 120); do wget -qO- http://127.0.0.1:8080/ && exit 0; sleep 0.5; done; exit 1"}
	run.Sidecars = []v1.TaskSidecar{{Name: "web", Spec: v1.RuntimeSpec{Image: busybox, Volumes: []v1.VolumeMount{},
		Command: &[]string{"sh", "-c",
			"mkdir -p /tmp/www && echo hello-from-sidecar > /tmp/www/index.html && exec httpd -f -p 127.0.0.1:8080 -h /tmp/www"}}}}
	if outcome := startTask(t, ctx, tasks, taskWork, run); outcome.State != v1.ResultRunning {
		t.Fatalf("%+v", outcome)
	}
	outcome := waitOutcomeWithin(t, recorder, taskWork)
	if outcome.State != v1.ResultSucceeded || !strings.Contains(outcome.Output, "hello-from-sidecar") {
		t.Fatalf("%+v", outcome)
	}
	containers, err := integrationRuntime.List(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, container := range containers {
		if container.ID == run.ID || container.ID == sidecarID(run.ID, "web") {
			t.Fatalf("the container %s outlived its task", container.ID)
		}
	}
}
