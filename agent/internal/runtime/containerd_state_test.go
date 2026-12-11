package runtime

import (
	"context"
	"errors"
	"fmt"
	"testing"

	containerd "github.com/containerd/containerd/v2/client"
	"github.com/containerd/containerd/v2/core/containers"
	"github.com/containerd/containerd/v2/pkg/cio"
	"github.com/containerd/errdefs"
)

// stubContainer is a containerd container whose task is task, or err.
type stubContainer struct {
	containerd.Container
	task    containerd.Task
	err     error
	deleted bool
}

func (s *stubContainer) Task(context.Context, cio.Attach) (containerd.Task, error) {
	if s.err != nil {
		return nil, s.err
	}
	return s.task, nil
}

func (s *stubContainer) Delete(context.Context, ...containerd.DeleteOpts) error {
	s.deleted = true
	return nil
}

// stubTask is a containerd task whose status is status, or err.
type stubTask struct {
	containerd.Task
	status  containerd.ProcessStatus
	err     error
	deleted bool
}

func (s *stubTask) Status(context.Context) (containerd.Status, error) {
	return containerd.Status{Status: s.status}, s.err
}

func (s *stubTask) Pid() uint32 { return 7 }

func (s *stubTask) Delete(context.Context, ...containerd.ProcessDeleteOpts) (*containerd.ExitStatus, error) {
	s.deleted = true
	return nil, nil
}

// A task containerd cannot read, as when its shim does not answer within containerd's two seconds, may run.
func TestATaskContainerdCannotReadMayRun(t *testing.T) {
	notFound := fmt.Errorf("no running task found: %w", errdefs.ErrNotFound)
	timeout := errors.New("context deadline exceeded")
	for _, test := range []struct {
		name      string
		container *stubContainer
		want      TaskState
	}{
		{"no task", &stubContainer{err: notFound}, TaskNone},
		{"the task is not read", &stubContainer{err: timeout}, TaskUnknown},
		{"its task went", &stubContainer{task: &stubTask{err: notFound}}, TaskNone},
		{"its status is not read", &stubContainer{task: &stubTask{err: timeout}}, TaskUnknown},
		{"its shim does not answer", &stubContainer{task: &stubTask{status: containerd.Unknown}}, TaskUnknown},
		{"created, never started", &stubContainer{task: &stubTask{status: containerd.Created}}, TaskNone},
		{"running", &stubContainer{task: &stubTask{status: containerd.Running}}, TaskRunning},
	} {
		t.Run(test.name, func(t *testing.T) {
			c := &Containerd{Cgroups: t.TempDir()}
			if got := c.observe(context.Background(), test.container, containers.Container{ID: "r-a"}); got.Task != test.want {
				t.Fatalf("%s, want %s", got.Task, test.want)
			}
		})
	}
}

func TestAContainerWhoseTaskCannotBeReadIsNotRemoved(t *testing.T) {
	container := &stubContainer{err: errors.New("context deadline exceeded")}
	if err := removeContainer(context.Background(), container); err == nil || container.deleted {
		t.Fatalf("a container whose process may run was removed: %v", err)
	}
	task := &stubTask{status: containerd.Running}
	container = &stubContainer{task: task}
	if err := removeContainer(context.Background(), container); err != nil || !task.deleted || !container.deleted {
		t.Fatalf("%v, task deleted %t, container deleted %t", err, task.deleted, container.deleted)
	}
	container = &stubContainer{err: fmt.Errorf("no running task found: %w", errdefs.ErrNotFound)}
	if err := removeContainer(context.Background(), container); err != nil || !container.deleted {
		t.Fatalf("%v, container deleted %t", err, container.deleted)
	}
}
