package update

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"time"
)

// Supervise is `fastploy-agent supervise-update <version>`, run by fastploy-agent-update@<version>.service from the
// previous binary: it swaps the staged Agent in, restarts it, and restores the previous one unless the new Agent
// confirms within 90 seconds, or as soon as it crashed CrashesBeforeRollback times. It may run again at any point (a restart of its unit, a reboot): a run after the swap
// waits 90 seconds anew, and a run after the rollback starts the restored Agent again, since the run before it failed
// to.
func (u *Updater) Supervise(ctx context.Context, version string) error {
	state, err := u.ReadState()
	if err != nil || state == nil || state.Version != version {
		return err
	}
	if state.Phase == PhaseRolledBack {
		// The restored Agent clears the state once it runs: until then, its start is what this unit still owes.
		return u.restartRestored(ctx)
	}
	if u.isConfirmed(state) {
		return u.removeNext()
	}
	if state.Phase == PhaseStaged {
		if state, err = u.swap(version); err != nil || state == nil {
			return err
		}
		// From here on the supervisor ends in a confirmation or a rollback, whatever fails on the way.
		if err := u.restart(ctx); err != nil {
			reason := fmt.Sprintf("Agent %s could not be started (%v), so Agent %s was restored.", state.Version,
				err, state.Previous)
			if rollback := u.decide(ctx, reason); rollback != nil {
				return rollback
			}
			return err
		}
	}
	failure := u.waitConfirmed(ctx, state)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return u.decide(ctx, fmt.Sprintf("Agent %s %s, so Agent %s was restored.", state.Version, failure, state.Previous))
}

// swap puts the staged Agent in place under the update's lock and records it: a copy beside the live binary, synced
// and renamed over it, since /var/lib and /usr/local/bin may be different filesystems. It returns nil for an update
// the Agent gave up on meanwhile.
func (u *Updater) swap(version string) (*State, error) {
	unlock, err := u.lock()
	if err != nil {
		return nil, err
	}
	defer unlock()
	state, err := u.ReadState()
	if err != nil || state == nil || state.Version != version || state.Phase != PhaseStaged {
		return state, err
	}
	// A staged binary already gone was swapped before a crash that kept the state from saying so.
	if next, err := os.ReadFile(u.next()); err == nil {
		if err := writeFile(u.Binary, next, 0o755); err != nil {
			return nil, fmt.Errorf("swap in Agent %s: %w", state.Version, err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	swapped := u.Now().UTC()
	state.Phase, state.SwappedAt = PhaseSwapped, &swapped
	if err := u.writeState(*state); err != nil {
		return nil, err
	}
	return state, u.removeNext()
}

func (u *Updater) removeNext() error {
	if err := os.Remove(u.next()); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// restart restarts the Agent alone: containerd, its shims and fastploy-proxy run under units of their own, so an
// Agent update restarts no container and drops no connection.
func (u *Updater) restart(ctx context.Context) error {
	return u.Systemctl(ctx, "restart", "fastploy-agent.service")
}

// restartRestored starts the restored Agent, clearing first the failures the new one left on its unit, so a new
// Agent that crashed until systemd stopped starting it does not keep the previous one from starting either.
func (u *Updater) restartRestored(ctx context.Context) error {
	if err := u.Systemctl(ctx, "reset-failed", "fastploy-agent.service"); err != nil {
		return err
	}
	return u.restart(ctx)
}

// waitConfirmed waits until the new Agent confirmed, crashed too often or the time is up, and answers how it failed.
func (u *Updater) waitConfirmed(ctx context.Context, state *State) string {
	deadline := time.NewTimer(u.within())
	defer deadline.Stop()
	for !u.isConfirmed(state) {
		select {
		case <-ctx.Done():
			return "was not awaited"
		case <-deadline.C:
			return fmt.Sprintf("did not confirm within %d seconds", int(u.within()/time.Second))
		case <-time.After(u.Pause):
		}
		if u.Crashes != nil && u.Crashes(ctx) >= CrashesBeforeRollback {
			return fmt.Sprintf("crashed %d times as it started", CrashesBeforeRollback)
		}
	}
	return ""
}

// decide ends the update under its lock: kept when the new Agent confirmed, otherwise rolled back for reason. The new
// Agent's confirmation takes the same lock, so it lands before the decision, or after it and is refused.
func (u *Updater) decide(ctx context.Context, reason string) error {
	unlock, err := u.lock()
	if err != nil {
		return err
	}
	state, err := u.ReadState()
	if err != nil || state == nil || state.Phase == PhaseRolledBack || u.isConfirmed(state) {
		unlock()
		if err == nil && state != nil && u.isConfirmed(state) {
			slog.Info("the new Agent confirmed", "version", state.Version)
		}
		return err
	}
	if err := copyFile(u.previous(), u.Binary, 0o755); err != nil {
		unlock()
		return fmt.Errorf("restore Agent %s: %w", state.Previous, err)
	}
	state.Phase, state.Reason = PhaseRolledBack, reason
	err = u.writeState(*state)
	unlock()
	if err != nil {
		return err
	}
	slog.Warn("the new Agent is rolled back", "version", state.Version, "previous", state.Previous, "reason", reason)
	return u.restartRestored(ctx)
}
