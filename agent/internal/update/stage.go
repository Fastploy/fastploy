package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/release"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// downloadTries is how often a binary is downloaded before the update fails; a binary that is not the pinned one
// fails at once.
const downloadTries = 3

// errIntegrity marks a downloaded binary that is not the one the release pins; downloading it again cannot help.
var errIntegrity = errors.New("the downloaded Agent does not match the signed release, so this Server refused it")

// Updater updates the Agent it runs in.
type Updater struct {
	Paths
	Keys release.Keys
	// Version is the running Agent's.
	Version      string
	Architecture string
	// Download is a signed GET of target under the agents URL, at most limit bytes.
	Download func(ctx context.Context, target string, limit int64) ([]byte, error)
	// Systemctl runs systemctl with args.
	Systemctl func(ctx context.Context, args ...string) error
	// Crashes is how often systemd started the Agent again since its last restart; nil counts none.
	Crashes func(ctx context.Context) int
	Now     func() time.Time
	// Pause is the wait between two downloads and between two looks for a confirmation.
	Pause time.Duration
	// Within is how long a new Agent has to confirm; ConfirmWithin when zero.
	Within time.Duration
}

func (u *Updater) within() time.Duration {
	if u.Within == 0 {
		return ConfirmWithin
	}
	return u.Within
}

// Execute is the update work item: it checks the signed release before anything is downloaded, refuses an Agent older
// than the running one, downloads and verifies the new binary, stages it and starts the supervisor. The item is
// handed over (work.Outcome): the Agent that runs after the supervisor finishes it.
func (u *Updater) Execute(ctx context.Context, item v1.Work, payload any) work.Outcome {
	update := payload.(*v1.Update)
	manifest, _, err := u.Keys.Verify(update.Release, update.ReleaseSignature)
	if err != nil {
		return work.Failed(err)
	}
	if _, err := manifest.Agent(u.Architecture, update.Version, update.SHA256, update.Size); err != nil {
		return work.Failed(err)
	}
	if order, comparable := release.Compare(update.Version, u.Version); comparable && order < 0 {
		return work.Failed(fmt.Errorf("Agent %s is older than the running %s, %w", update.Version, u.Version,
			release.ErrUntrusted))
	} else if comparable && order == 0 {
		return work.Outcome{State: v1.ResultSucceeded, Output: "Agent " + u.Version + " runs already."}
	}
	if state, err := u.ReadState(); err != nil || state != nil {
		return work.Failed(fmt.Errorf("another Agent update is completing: %v", stateOrError(state, err)))
	}
	binary, err := u.download(ctx, release.AgentFile(u.Architecture), manifest.Version, update)
	if err != nil {
		return work.Failed(err)
	}
	if err := u.stage(item.ID, update.Version, update.SHA256, binary); err != nil {
		_ = u.clear()
		return work.Failed(fmt.Errorf("the new Agent was not staged: %w", err))
	}
	if err := u.Systemctl(ctx, "start", "--no-block", UnitName(update.Version)); err != nil {
		_ = u.clear()
		return work.Failed(fmt.Errorf("the Agent update could not start: %w", err))
	}
	return work.Outcome{State: v1.ResultRunning}
}

func stateOrError(state *State, err error) string {
	if err != nil {
		return err.Error()
	}
	return "Agent " + state.Version + " is " + state.Phase
}

// download fetches the binary from the release, `GET /v1/releases/{version}/{file}`, and checks its size and SHA-256.
func (u *Updater) download(ctx context.Context, file, releaseVersion string, update *v1.Update) ([]byte, error) {
	var err error
	for try := 1; try <= downloadTries; try++ {
		var binary []byte
		binary, err = u.Download(ctx, "/v1/releases/"+releaseVersion+"/"+file, update.Size)
		if err == nil {
			sum := sha256.Sum256(binary)
			if int64(len(binary)) != update.Size || hex.EncodeToString(sum[:]) != update.SHA256 {
				return nil, errIntegrity
			}
			return binary, nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(u.Pause * time.Duration(try)):
		}
	}
	return nil, fmt.Errorf("the new Agent was not downloaded: %w", err)
}

// stage keeps the new binary as .next and the live one as .previous, then records the update. A confirmation an
// earlier update to the same version left is deleted, so only this update's new Agent confirms it.
func (u *Updater) stage(workID, version, sha256 string, binary []byte) error {
	if err := os.MkdirAll(u.Directory, 0o700); err != nil {
		return err
	}
	if err := os.Remove(u.confirmed(version)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := writeFile(u.next(), binary, 0o755); err != nil {
		return err
	}
	if err := copyFile(u.Binary, u.previous(), 0o755); err != nil {
		return err
	}
	return u.writeState(State{WorkID: workID, Version: version, SHA256: sha256, Previous: u.Version,
		Phase: PhaseStaged, StagedAt: u.Now().UTC()})
}
