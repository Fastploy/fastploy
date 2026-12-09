package install

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// finalizeUnit removes the Agent after FINALIZE: a service, and a timer that starts it 30 seconds after FINALIZE was
// answered or after the next boot, so a reboot in between does not leave the Agent behind.
const finalizeUnit = "fastploy-finalize"

// Command runs a program and returns its output, standard error included.
type Command func(ctx context.Context, name string, args ...string) ([]byte, error)

// Cleanup runs the cleanup work of a Server being removed, the uninstall half of install step 12. The session's Agent
// runs in a sandbox, so it starts `fastploy-agent uninstall` in units outside it, as it does --apply-security.
type Cleanup struct {
	// Run runs systemd-run and systemctl.
	Run       Command
	WriteFile func(path string, data []byte, mode os.FileMode) error
	Binary    string
	// Units is where systemd reads unit files, /etc/systemd/system.
	Units string
	// Poll is the wait between looks at a cleanup that another delivery of the same item started.
	Poll time.Duration
}

// SystemCleanup is the running Server's.
func SystemCleanup() Cleanup {
	return Cleanup{Run: systemCommand, WriteFile: hostpolicy.SystemHost().WriteFile, Binary: SystemPaths().Binary,
		Units: "/etc/systemd/system", Poll: 2 * time.Second}
}

// Executor is the cleanup kind's executor. UNINSTALL undoes every step but the Agent's own and answers when that is
// done; FINALIZE answers at once, and the Agent, its identity and its unit go once that answer was delivered. Both
// are safe to run again.
func (c Cleanup) Executor() work.Executor {
	return func(ctx context.Context, item v1.Work, payload any) work.Outcome {
		cleanup := payload.(*v1.Cleanup)
		switch cleanup.Mode {
		case "UNINSTALL":
			return c.uninstall(ctx, item.ID, cleanup.EraseData)
		case "FINALIZE":
			if err := c.armFinalize(ctx, item.ID); err != nil {
				return work.Failed(fmt.Errorf("finalize failed: %w", err))
			}
			return work.Outcome{State: v1.ResultSucceeded,
				Output: "The Agent removes itself 30 seconds after this answer arrives, after a reboot too."}
		default:
			return work.Failed(fmt.Errorf("unknown cleanup mode %q", cleanup.Mode))
		}
	}
}

// uninstall runs `uninstall --keep-agent` in a transient unit named after the work item, so a second delivery of the
// item cannot run it beside the first: systemd refuses the name while the first runs, and the second waits for it,
// then runs it again, which finds everything done and says so.
func (c Cleanup) uninstall(ctx context.Context, workID string, eraseData bool) work.Outcome {
	unit := "fastploy-cleanup-" + workID
	args := []string{"--wait", "--pipe", "--quiet", "--collect", "--unit", unit, "--property", "RuntimeMaxSec=3600",
		c.Binary, "uninstall", "--keep-agent"}
	if eraseData {
		args = append(args, "--erase-data")
	}
	for {
		output, err := c.Run(ctx, "systemd-run", args...)
		if err == nil {
			return work.Outcome{State: v1.ResultSucceeded, Output: string(output)}
		}
		if !strings.Contains(string(output), "already loaded") {
			return work.Outcome{State: v1.ResultFailed, Output: string(output), Error: "uninstall failed: " + err.Error()}
		}
		if err := c.waitFor(ctx, unit+".service"); err != nil {
			return work.Failed(err)
		}
	}
}

func (c Cleanup) waitFor(ctx context.Context, unit string) error {
	for {
		output, _ := c.Run(ctx, "systemctl", "is-active", unit)
		if state := strings.TrimSpace(string(output)); state != "active" && state != "activating" {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(c.Poll):
		}
	}
}

// armFinalize writes the finalize service and its timer, and starts the timer. The service waits for this item's
// result to be delivered before it removes the journal that holds it.
func (c Cleanup) armFinalize(ctx context.Context, workID string) error {
	service := `[Unit]
Description=Fastploy removes its Agent from this Server
[Service]
Type=oneshot
ExecStart=` + c.Binary + ` uninstall --finalize ` + workID + `
`
	timer := `[Unit]
Description=Fastploy removes its Agent from this Server, 30 seconds after the control plane was answered
[Timer]
OnActiveSec=30s
OnBootSec=30s
[Install]
WantedBy=timers.target
`
	for name, content := range map[string]string{".service": service, ".timer": timer} {
		if err := c.WriteFile(c.Units+"/"+finalizeUnit+name, []byte(content), 0o644); err != nil {
			return err
		}
	}
	for _, args := range [][]string{{"daemon-reload"}, {"enable", finalizeUnit + ".timer"},
		{"restart", finalizeUnit + ".timer"}} {
		if output, err := c.Run(ctx, "systemctl", args...); err != nil {
			return fmt.Errorf("systemctl %s: %w: %s", strings.Join(args, " "), err, bytes.TrimSpace(output))
		}
	}
	return nil
}

func systemCommand(ctx context.Context, name string, args ...string) ([]byte, error) {
	command := exec.CommandContext(ctx, name, args...)
	command.Env = append(os.Environ(), "LC_ALL=C")
	var output bytes.Buffer
	command.Stdout, command.Stderr = &output, &output
	err := command.Run()
	return output.Bytes(), err
}
