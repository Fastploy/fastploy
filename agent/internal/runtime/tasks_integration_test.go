//go:build integration

package runtime

import (
	"context"
	"strings"
	"testing"
	"time"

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
			recorder := &taskRecorder{outcomes: map[string]work.Outcome{}, progress: map[string]v1.TaskResult{}}
			tasks := &Tasks{Reconciler: realReconciler(t, Store{Directory: t.TempDir()}), Finish: recorder.finish,
				Progress: recorder.report}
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
	recorder := &taskRecorder{outcomes: map[string]work.Outcome{}, progress: map[string]v1.TaskResult{}}
	tasks := &Tasks{Reconciler: realReconciler(t, Store{Directory: t.TempDir()}), Finish: recorder.finish,
		Progress: recorder.report}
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
