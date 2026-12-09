package runtime

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/containerd/containerd/api/types/runc/options"
	containerd "github.com/containerd/containerd/v2/client"
	"github.com/containerd/containerd/v2/contrib/seccomp"
	"github.com/containerd/containerd/v2/pkg/cio"
	"github.com/containerd/containerd/v2/pkg/oci"
	"github.com/opencontainers/runtime-spec/specs-go"

	"github.com/fastploy/fastploy/agent/internal/initproc"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	// checkID is the runtime check's container, one at a time.
	checkID = "fastploy-runtime-check"
	// LabelCheck marks the runtime check's container, which List leaves out: no Replica owns it.
	LabelCheck = "fastploy.com/check"
	// checkLimit is how long the check's process may take: it takes under a second, and one that has not dropped its
	// privileges by then never will.
	checkLimit = time.Minute
	// answerLimit is how long containerd may take to answer after a restart before the check fails.
	answerLimit = time.Minute
)

// checkLock keeps the runtime check to one at a time: runtime.check and a Server bundle's upgrade may ask together.
var checkLock sync.Mutex

// CheckPrivilegeDrop is the runtime check's container: started as root from an empty root filesystem with fastploy-init
// alone, under the security defaults of every Replica, it drops to an unprivileged user with Go's setgroups, setgid and
// setuid, as gosu and every database image's entrypoint do, and exits. Kernel 7.0.0-42 made exactly that hang, so every
// database failed to start while the Server looked healthy. An error says why the check failed: the container could not
// run, its process failed, or it did not finish within a minute and was killed.
func (c *Containerd) CheckPrivilegeDrop(ctx context.Context, init string) error {
	checkLock.Lock()
	defer checkLock.Unlock()
	client, err := c.connected()
	if err != nil {
		return err
	}
	// A check an Agent restart cut short leaves its container behind.
	if err := c.Remove(ctx, checkID); err != nil {
		return fmt.Errorf("the previous check's container: %w", err)
	}
	if err := os.MkdirAll(c.Checks, 0o700); err != nil {
		return err
	}
	root, err := os.MkdirTemp(c.Checks, "root-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(root)
	if err := os.Chmod(root, 0o755); err != nil {
		return err
	}
	container, err := client.NewContainer(ctx, checkID,
		containerd.WithContainerLabels(map[string]string{LabelCheck: "privilege-drop"}),
		containerd.WithRuntime(runcRuntime, &options.Options{Root: c.Runc}),
		containerd.WithNewSpec(checkSpec(root, init)...),
	)
	if err != nil {
		return fmt.Errorf("the check's container was not made: %w", err)
	}
	defer func() { _ = c.Remove(context.WithoutCancel(ctx), checkID) }()
	return c.runCheck(ctx, container)
}

// checkSpec is the check's container: the empty root filesystem, fastploy-init bound read-only, root's user and the
// security defaults of every Replica, small limits.
func checkSpec(root, init string) []oci.SpecOpts {
	return []oci.SpecOpts{
		oci.WithRootFSPath(root),
		oci.WithProcessArgs(initproc.Path, initproc.CheckFlag),
		oci.WithMounts([]specs.Mount{{Destination: initproc.Path, Type: "bind", Source: init,
			Options: []string{"rbind", "ro", "nosuid", "nodev"}}}),
		oci.WithUIDGID(0, 0),
		oci.WithHostname(checkID),
		oci.WithDroppedCapabilities([]string{"CAP_NET_RAW"}),
		oci.WithNoNewPrivileges,
		seccomp.WithDefaultProfile(),
		oci.WithPidsLimit(64),
		oci.WithMemoryLimit(64 << 20),
	}
}

// runCheck starts the check's task and waits at most checkLimit for it to exit 0, killing it after.
func (c *Containerd) runCheck(ctx context.Context, container containerd.Container) error {
	if err := os.MkdirAll(c.FIFOs, 0o700); err != nil {
		return err
	}
	var output lockedBuffer
	task, err := container.NewTask(ctx, cio.NewCreator(cio.WithStreams(nil, &output, &output),
		cio.WithFIFODir(c.FIFOs)))
	if err != nil {
		return fmt.Errorf("the check's container did not start: %w", err)
	}
	exited, err := task.Wait(ctx)
	if err == nil {
		err = task.Start(ctx)
	}
	if err != nil {
		return fmt.Errorf("the check's container did not start: %w", err)
	}
	timer := time.NewTimer(checkLimit)
	defer timer.Stop()
	select {
	case status := <-exited:
		code, _, err := status.Result()
		if err != nil {
			return err
		}
		if code != 0 {
			return fmt.Errorf("its process exited with code %d: %s", code, output.tail())
		}
		return nil
	case <-timer.C:
		_ = task.Kill(context.WithoutCancel(ctx), syscall.SIGKILL)
		return fmt.Errorf("its process did not finish within %s", checkLimit)
	case <-ctx.Done():
		return ctx.Err()
	}
}

// lockedBuffer collects the check's output, which the shim's copy writes while the Agent may read it.
type lockedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.buffer.Len() < 4096 {
		b.buffer.Write(data)
	}
	return len(data), nil
}

func (b *lockedBuffer) tail() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	if text := strings.TrimSpace(b.buffer.String()); text != "" {
		return text
	}
	return "no output"
}

// Checker is what the runtime check needs of the runtime.
type Checker interface {
	Healthy(ctx context.Context) error
	CheckPrivilegeDrop(ctx context.Context, init string) error
}

// RuntimeCheck is the runtime check: containerd answers within a minute, and a container drops its
// privileges. The control plane asks for it after a System update restart (runtime.check), and a Server bundle that
// changed the runtime runs it before it is kept.
type RuntimeCheck struct {
	Runtime Checker
	// Init is fastploy-init on the host, the check's process.
	Init string
	// Pause is how long it waits between asking containerd again; a second when zero.
	Pause time.Duration
}

// ErrRuntimeCheck marks a check that ran and failed, as opposed to one that could not be asked for.
var ErrRuntimeCheck = errors.New("the runtime check failed")

// Run answers nil once containerd answers and the check's container dropped its privileges, else why not.
func (r RuntimeCheck) Run(ctx context.Context) error {
	if err := r.answers(ctx); err != nil {
		return fmt.Errorf("%w: Fastploy's containerd did not answer within %s: %w", ErrRuntimeCheck, answerLimit, err)
	}
	if err := r.Runtime.CheckPrivilegeDrop(ctx, r.Init); err != nil {
		return fmt.Errorf("%w: a container could not drop to an unprivileged user, as every database image does "+
			"when it starts: %w", ErrRuntimeCheck, err)
	}
	return nil
}

// answers waits until containerd answers, at most answerLimit.
func (r RuntimeCheck) answers(ctx context.Context) error {
	pause := r.Pause
	if pause == 0 {
		pause = time.Second
	}
	deadline := time.Now().Add(answerLimit)
	for {
		err := r.Runtime.Healthy(ctx)
		if err == nil || time.Now().After(deadline) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(pause):
		}
	}
}

// Execute runs runtime.check.
func (r RuntimeCheck) Execute(ctx context.Context, _ v1.Work, _ any) work.Outcome {
	if err := r.Run(ctx); err != nil {
		return work.Failed(err)
	}
	return work.Outcome{State: v1.ResultSucceeded,
		Output: "containerd answers, and a container dropped to an unprivileged user."}
}
