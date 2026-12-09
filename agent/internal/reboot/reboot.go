// Package reboot restarts a Server for its System update: into the kernel the item names, once, with the kernel to
// fall back to as the one every boot uses. The item is journalled RESTARTING before the restart, and the Agent that
// starts after the boot reports how it ended.
package reboot

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/fastploy/fastploy/agent/internal/kernel"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	// toldWait is how long the Agent waits for the control plane to hear RESTARTING before it restarts the Server
	// anyway: the result after the boot tells it too.
	toldWait = time.Minute
	// toldEvery is how often it looks during that wait.
	toldEvery = time.Second
	// shutdownWait is how long a Server asked to restart may take to stop the Agent; one still running after it did
	// not restart.
	shutdownWait = 10 * time.Minute
)

// Host is how the restart reaches the Server; tests replace it. SystemHost is the real one.
type Host struct {
	// BootID is the Linux boot ID, which changes with every boot.
	BootID func() (string, error)
	// Kernel is the release of the running kernel.
	Kernel func() (string, error)
	// PrepareBoot makes fallback the kernel every boot uses and boots kernel once (kernel.PrepareBoot).
	PrepareBoot func(ctx context.Context, kernel, fallback string) error
	// Reboot asks systemd to restart the Server, and returns once it took the request.
	Reboot func(ctx context.Context) error
}

// SystemHost reads the boot and the kernel from /proc and restarts with systemctl, which systemctl runs.
func SystemHost(systemctl func(ctx context.Context, args ...string) error) Host {
	return Host{
		BootID:      func() (string, error) { return firstLine("/proc/sys/kernel/random/boot_id") },
		Kernel:      func() (string, error) { return firstLine("/proc/sys/kernel/osrelease") },
		PrepareBoot: kernel.PrepareBoot,
		Reboot:      func(ctx context.Context) error { return systemctl(ctx, "reboot") },
	}
}

func firstLine(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	line, _, _ := strings.Cut(string(data), "\n")
	return strings.TrimSpace(line), nil
}

// Rebooter runs reboot work.
type Rebooter struct {
	Host Host
	// Restarting journals the item RESTARTING in a boot and sends it (work.Runner.Restarting).
	Restarting func(id, boot string) error
	// Acknowledged says the control plane has the item's journalled state (work.Runner.Acknowledged).
	Acknowledged func(id string) bool
	// After is the clock the waits run on; time.After when nil.
	After func(time.Duration) <-chan time.Time
}

func (r *Rebooter) after(wait time.Duration) <-chan time.Time {
	if r.After == nil {
		return time.After(wait)
	}
	return r.After(wait)
}

// Execute restarts the Server. Its outcome is FAILED when the Server could not be asked to restart, or did not stop
// the Agent within 10 minutes of being asked; otherwise the item stays RESTARTING for Restarted to end.
func (r *Rebooter) Execute(ctx context.Context, item v1.Work, payload any) work.Outcome {
	request := payload.(*v1.Reboot)
	boot, err := r.Host.BootID()
	if err != nil {
		return failed("The Server was not restarted: its boot could not be read: %v", err)
	}
	if err := r.chooseKernel(ctx, request); err != nil {
		return failed("The Server was not restarted: the kernel it boots could not be chosen: %v", err)
	}
	if err := r.Restarting(item.ID, boot); err != nil {
		return failed("The Server was not restarted: the Agent could not record the restart: %v", err)
	}
	r.waitUntilTold(ctx, item.ID)
	if ctx.Err() != nil {
		return work.Outcome{State: v1.ResultRestarting}
	}
	if err := r.Host.Reboot(ctx); err != nil {
		return failed("The Server could not be restarted: %v", err)
	}
	select {
	case <-ctx.Done():
		// The shutdown stops the Agent: the Agent after the boot reports the restart.
		return work.Outcome{State: v1.ResultRestarting}
	case <-r.after(shutdownWait):
		return failed("The Server did not restart within %d minutes of being asked to.", int(shutdownWait.Minutes()))
	}
}

// chooseKernel boots the item's kernel once, falling back to its fallback kernel, or to the same one when it names
// none. A Server without GRUB boots its default kernel, and Restarted says whether that was the one named.
func (r *Rebooter) chooseKernel(ctx context.Context, request *v1.Reboot) error {
	if request.Kernel == nil {
		return nil
	}
	fallback := *request.Kernel
	if request.FallbackKernel != nil {
		fallback = *request.FallbackKernel
	}
	err := r.Host.PrepareBoot(ctx, *request.Kernel, fallback)
	if errors.Is(err, kernel.ErrNoGRUB) {
		slog.Warn("the Server restarts into its default kernel", "kernel", *request.Kernel, "error", err)
		return nil
	}
	return err
}

// waitUntilTold waits, up to a minute, until the control plane has the item's RESTARTING, so the System update shows
// the restart while the Server is away.
func (r *Rebooter) waitUntilTold(ctx context.Context, id string) {
	for range int(toldWait / toldEvery) {
		if r.Acknowledged(id) {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-r.after(toldEvery):
		}
	}
}

// Restarted ends a restart the journal holds, once the Agent starts again: SUCCEEDED when the Server booted again,
// into the kernel the item named, if it named one; FAILED otherwise. Either end after a boot carries the kernel it
// booted.
func (r *Rebooter) Restarted(entry work.Entry) work.Outcome {
	boot, err := r.Host.BootID()
	if err != nil {
		return failed("Fastploy could not tell whether the Server restarted: its boot could not be read: %v", err)
	}
	if entry.Boot == "" || boot == entry.Boot {
		return failed("The Server did not restart: its Agent started again in the same boot.")
	}
	running, err := r.Host.Kernel()
	if err != nil {
		return failed("The Server restarted, but its kernel could not be read: %v", err)
	}
	payload, err := entry.Work.DecodePayload()
	if err != nil {
		return work.Failed(err)
	}
	booted := v1.RebootResult{Kernel: running}
	if request, ok := payload.(*v1.Reboot); ok && request.Kernel != nil && running != *request.Kernel {
		outcome := failed("The Server restarted on kernel %s, not on kernel %s, which it was to boot.", running,
			*request.Kernel)
		outcome.Data = booted
		return outcome
	}
	return work.Outcome{State: v1.ResultSucceeded, Output: fmt.Sprintf("The Server restarted on kernel %s.", running),
		Data: booted}
}

func failed(format string, args ...any) work.Outcome {
	return work.Outcome{State: v1.ResultFailed, Error: fmt.Sprintf(format, args...)}
}
