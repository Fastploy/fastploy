package volumes

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// Command runs a program and returns its output, standard error included.
type Command func(ctx context.Context, name string, args ...string) ([]byte, error)

// Outside runs the volume filesystem's work beyond what the session's sandboxed Agent may: it starts
// `fastploy-agent` in a transient unit outside the sandbox, as the security work does.
type Outside struct {
	// Run runs systemd-run and systemctl.
	Run    Command
	Binary string
	// Poll is how often a redelivered item checks whether the first delivery's unit still runs.
	Poll time.Duration
}

// SystemOutside is the running Server's.
func SystemOutside() Outside {
	return Outside{Run: systemCommand, Binary: SystemPaths().Binary, Poll: 2 * time.Second}
}

// Grow is the volumes.grow kind's executor: `fastploy-agent volumes grow` in a transient unit named after the work
// item, since growing a loop file and the filesystem on it needs what the sandbox does not allow. Growing to a size
// already reached grows nothing, so a second delivery is safe.
func (o Outside) Grow() work.Executor {
	return func(ctx context.Context, item v1.Work, payload any) work.Outcome {
		args := []string{"volumes", "grow"}
		if size := payload.(*v1.VolumesGrow).SizeBytes; size != nil {
			args = append(args, "--size", strconv.FormatInt(*size, 10))
		}
		output, err := o.transient(ctx, "fastploy-volumes-grow-"+item.ID, args...)
		if err != nil {
			return work.Outcome{State: v1.ResultFailed, Output: string(output), Error: "growth failed: " + err.Error()}
		}
		return work.Outcome{State: v1.ResultSucceeded, Output: string(output)}
	}
}

// transient runs the Agent with args in a transient unit named unit, outside the sandbox, and waits for it to end. A
// second delivery of the same item cannot run it beside the first: systemd refuses the name while the first runs,
// and the second waits for it, then runs it again, which finds the work done and says so.
func (o Outside) transient(ctx context.Context, unit string, args ...string) ([]byte, error) {
	command := append([]string{"--wait", "--pipe", "--quiet", "--collect", "--unit", unit, "--property",
		"RuntimeMaxSec=3600", o.Binary}, args...)
	for {
		output, err := o.Run(ctx, "systemd-run", command...)
		if err == nil || !strings.Contains(string(output), "already loaded") {
			return output, err
		}
		if err := o.waitFor(ctx, unit+".service"); err != nil {
			return nil, err
		}
	}
}

func (o Outside) waitFor(ctx context.Context, unit string) error {
	for {
		output, _ := o.Run(ctx, "systemctl", "is-active", unit)
		if state := strings.TrimSpace(string(output)); state != "active" && state != "activating" {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(o.Poll):
		}
	}
}

func systemCommand(ctx context.Context, name string, args ...string) ([]byte, error) {
	var output bytes.Buffer
	command := exec.CommandContext(ctx, name, args...)
	// transient reads systemd-run's refusal, which must be in English.
	command.Env = append(os.Environ(), "LC_ALL=C")
	command.Stdout, command.Stderr = &output, &output
	err := command.Run()
	return output.Bytes(), err
}
