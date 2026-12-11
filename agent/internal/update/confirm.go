package update

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// staleStage is how long a staged update may wait for its supervisor's swap before the Agent gives up on it. The
// supervisor swaps within seconds of its start, and its unit restarts it after a failure.
const staleStage = 5 * time.Minute

// ErrRolledBack refuses a confirmation that comes after the rollback: the previous Agent is live again.
var ErrRolledBack = errors.New("the update was rolled back before this Agent confirmed it")

// Finish ends the update's work item (work.Runner.Finish).
type Finish func(id string, outcome work.Outcome) error

// Pending is an update the starting Agent must confirm: it is the new Agent, and the control plane has not heard
// from it yet.
type Pending struct {
	WorkID  string
	Version string
}

// Held says whether a work item is the update under way, which the Agent that runs after it finishes.
func (u *Updater) Held(entry work.Entry) bool {
	state, err := u.ReadState()
	return err == nil && state != nil && state.WorkID == entry.Work.ID
}

// Resume settles, when the Agent starts, an update a previous Agent left: the previous Agent restored after a rollback
// reports ROLLED_BACK; an update whose supervisor never swapped it in time fails; otherwise the supervisor is started
// again (after a reboot or a power loss it is gone), and the new Agent returns what it must confirm.
func (u *Updater) Resume(ctx context.Context, finish Finish) (*Pending, error) {
	if err := u.removeUnfinished(); err != nil {
		slog.Warn("what an interrupted update left was not removed", "error", err)
	}
	state, err := u.ReadState()
	if errors.Is(err, statefile.ErrDamaged) {
		// What it said of the update is gone, and the Agent that runs is the one to keep.
		slog.Error("the Agent update's state is damaged: the update is forgotten", "error", err)
		return nil, u.clear()
	}
	if err != nil || state == nil {
		return nil, err
	}
	live := u.isLive(state)
	switch {
	case state.Phase == PhaseRolledBack:
		return nil, u.end(state, finish, work.Outcome{State: v1.ResultRolledBack, Error: state.Reason})
	case live && u.isConfirmed(state):
		return nil, u.end(state, finish, confirmedOutcome(state.Version, "before a restart"))
	case state.Phase == PhaseSwapped && !live:
		// The previous Agent runs, but no supervisor recorded the rollback: it stopped after restoring it.
		reason := fmt.Sprintf("Agent %s did not confirm, and Agent %s runs again.", state.Version, u.Version)
		return nil, u.end(state, finish, work.Outcome{State: v1.ResultRolledBack, Error: reason})
	}
	if settled, err := u.settleStale(finish); settled || err != nil {
		return nil, err
	}
	if err := u.StartSupervisor(ctx); err != nil {
		return nil, err
	}
	if !live {
		return nil, nil
	}
	return &Pending{WorkID: state.WorkID, Version: state.Version}, nil
}

// StartSupervisor starts the supervisor of the update under way, if any: `fastploy-agent supervise-update` without a
// version, which fastploy-agent-update-boot.service runs after a reboot. systemd starts an instance already running
// only once.
func (u *Updater) StartSupervisor(ctx context.Context) error {
	state, err := u.ReadState()
	if err != nil || state == nil || state.Phase == PhaseRolledBack {
		return err
	}
	return u.Systemctl(ctx, "start", "--no-block", UnitName(state.Version))
}

// SettleStale fails a staged update whose supervisor did not swap it within 5 minutes, which the running Agent checks
// every minute, so a stuck update never waits for the next start.
func (u *Updater) SettleStale(finish Finish) error {
	_, err := u.settleStale(finish)
	return err
}

func (u *Updater) settleStale(finish Finish) (bool, error) {
	unlock, err := u.lock()
	if err != nil {
		return false, err
	}
	defer unlock()
	state, err := u.ReadState()
	if err != nil || state == nil || state.Phase != PhaseStaged || u.isLive(state) ||
		u.Now().Sub(state.StagedAt) <= staleStage {
		return false, err
	}
	reason := fmt.Sprintf("Agent %s was staged, but its update did not start within %s.", state.Version, staleStage)
	return true, u.end(state, finish, work.Outcome{State: v1.ResultFailed, Error: reason})
}

// Confirm is the new Agent's confirmation, once the control plane heard from it through how ("the session" or
// "HTTPS"): under the update's lock, so it never crosses the supervisor's decision, it records it for the supervisor
// and the update succeeds. ErrRolledBack refuses it once the previous Agent is live again.
func (u *Updater) Confirm(pending Pending, how string, finish Finish) error {
	unlock, err := u.lock()
	if err != nil {
		return err
	}
	defer unlock()
	state, err := u.ReadState()
	if err != nil || state == nil || state.WorkID != pending.WorkID {
		return err
	}
	if state.Phase == PhaseRolledBack || !u.isLive(state) {
		return ErrRolledBack
	}
	if err := writeFile(u.confirmed(pending.Version), []byte(pending.WorkID+"\n"), 0o600); err != nil {
		return err
	}
	if err := u.end(state, finish, confirmedOutcome(pending.Version, "through "+how)); err != nil {
		return err
	}
	return u.pruneConfirmations(pending.Version)
}

func confirmedOutcome(version, how string) work.Outcome {
	return work.Outcome{State: v1.ResultSucceeded, Output: "Agent " + version + " confirmed " + how + "."}
}

// end finishes the update's item and forgets the update. An item the journal no longer holds, pruned once it ended or
// lost with the journal, has nothing left to finish: the update is forgotten all the same, so it fails no later start.
func (u *Updater) end(state *State, finish Finish, outcome work.Outcome) error {
	if err := finish(state.WorkID, outcome); err != nil && !errors.Is(err, work.ErrNotJournalled) {
		return err
	}
	return u.clear()
}

func (u *Updater) pruneConfirmations(keep string) error {
	files, err := filepath.Glob(filepath.Join(u.Directory, "confirmed-*"))
	if err != nil {
		return err
	}
	for _, file := range files {
		if file != u.confirmed(keep) {
			if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	return nil
}
