package firewall

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"regexp"
	"time"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

// elementCount is the comment nft ends a set's size with.
var elementCount = regexp.MustCompile(`(?m)\s*# count \d+$`)

// list is the table as nft holds it, without what changes on its own: counters, and the sets' elements and their
// number.
func list(ctx context.Context, host hostpolicy.Host) ([]byte, error) {
	output, err := host.Run(ctx, nft, "-s", "-t", "list", "table", "inet", "fastploy")
	if err != nil {
		return nil, fmt.Errorf("the firewall's rules are not loaded: %w", err)
	}
	return elementCount.ReplaceAll(output, nil), nil
}

// Check reads the rules that are live, and fails unless they are the ones the Agent loaded last. It returns the
// lockdown they hold (hostpolicy's Lockdown values), empty before the control plane sent the first one.
func Check(ctx context.Context, host hostpolicy.Host) (lockdown string, err error) {
	err = locked(func() error {
		state, installed, err := readState(host)
		if err != nil {
			return err
		}
		if !installed {
			return errors.New("Fastploy's firewall is not installed")
		}
		if err := intact(ctx, host); err != nil {
			return err
		}
		if state.Security != nil {
			lockdown = state.Security.Lockdown
		}
		return nil
	})
	return lockdown, err
}

// intact fails unless the live table is the one loadTable listed. Callers hold the lock.
func intact(ctx context.Context, host hostpolicy.Host) error {
	live, err := list(ctx, host)
	if err != nil {
		return err
	}
	loaded, err := host.ReadFile(liveFile)
	if errors.Is(err, fs.ErrNotExist) {
		return errors.New("the firewall's rules were not checked since they changed")
	}
	if err != nil {
		return err
	}
	if string(live) != string(loaded) {
		return errors.New("the firewall's rules are not the ones Fastploy loaded")
	}
	return nil
}

// Keeper puts the table back when it is gone or someone changed it: after `nft flush ruleset`, a change by hand, or a
// boot whose load failed.
type Keeper struct {
	Host hostpolicy.Host
	// Report is called once when the rules cannot be put back, and once when they are back after that, so the
	// control plane hears of it before the next report is due.
	Report func()

	broken bool
}

// Run looks at the live rules at once and then every interval, until ctx ends.
func (k *Keeper) Run(ctx context.Context, every time.Duration) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		k.keep(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (k *Keeper) keep(ctx context.Context) {
	if _, err := k.Host.Stat(stateFile); errors.Is(err, fs.ErrNotExist) {
		return
	}
	err := locked(func() error { return putBack(ctx, k.Host) })
	if ctx.Err() != nil || (err != nil) == k.broken {
		return
	}
	k.broken = err != nil
	if k.broken {
		slog.Error("the firewall is not protecting this Server", "error", err)
	} else {
		slog.Info("the firewall protects this Server again")
	}
	k.Report()
}

// putBack loads the table again from the Server's state unless it is intact. A Server without one is left alone: the
// install has not reached the firewall, or it was uninstalled. A damaged state is rebuilt, and rules that are still
// live stay until the control plane sends them again: they are the ones it sent last.
func putBack(ctx context.Context, host hostpolicy.Host) error {
	state, installed, err := usableState(ctx, host)
	if err != nil || !installed {
		return err
	}
	reason := intact(ctx, host)
	if reason == nil {
		return nil
	}
	if err := loadTable(ctx, host, state); err != nil {
		return err
	}
	slog.Warn("the firewall's rules were loaded again", "reason", reason)
	return nil
}
