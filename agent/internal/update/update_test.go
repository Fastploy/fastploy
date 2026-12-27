package update

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/release"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const workID = "0a1b2c3d-0016-4000-8000-000000000016"

var (
	oldBinary = []byte("#!/bin/sh\necho 0.62.0\n")
	newBinary = []byte("#!/bin/sh\necho 0.63.0\n")
)

// server is a Server's files, its systemctl, and what its control plane serves.
type server struct {
	t        *testing.T
	paths    Paths
	private  ed25519.PrivateKey
	keys     release.Keys
	files    map[string][]byte
	mu       sync.Mutex
	fetched  []string
	commands []string
	// onRestart runs when the Agent is restarted, as the new Agent's start would.
	onRestart func()
	failStart error
	// fail answers these systemctl commands with an error, as a unit that does not exist yet.
	fail     map[string]error
	now      time.Time
	finished map[string]work.Outcome
	// changed is signalled whenever an item is finished.
	changed chan struct{}
}

func newServer(t *testing.T) *server {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	s := &server{t: t, paths: Paths{Binary: filepath.Join(root, "bin", "fastploy-agent"), Directory: filepath.Join(root, "agent")},
		private: private, keys: release.Keys{public}, files: map[string][]byte{"/v1/releases/0.63.0/fastploy-agent-linux-amd64": newBinary},
		now: time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC), finished: map[string]work.Outcome{}, changed: make(chan struct{}, 1)}
	if err := os.MkdirAll(filepath.Dir(s.paths.Binary), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.paths.Binary, oldBinary, 0o755); err != nil {
		t.Fatal(err)
	}
	return s
}

// agent is the Agent of version running on the Server.
func (s *server) agent(version string) *Updater {
	return &Updater{Paths: s.paths, Keys: s.keys, Version: version, Architecture: "amd64",
		Download: func(_ context.Context, target string, limit int64) ([]byte, error) {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.fetched = append(s.fetched, target)
			data, ok := s.files[target]
			if !ok {
				return nil, errors.New("the control plane answered 503")
			}
			if int64(len(data)) > limit {
				return nil, errors.New("the answer is larger than allowed")
			}
			return data, nil
		},
		Systemctl: func(_ context.Context, args ...string) error {
			s.mu.Lock()
			s.commands = append(s.commands, strings.Join(args, " "))
			restart, fail, failed := s.onRestart, s.failStart, s.fail[strings.Join(args, " ")]
			s.mu.Unlock()
			if args[0] == "start" && fail != nil {
				return fail
			}
			if failed != nil {
				return failed
			}
			if args[0] == "restart" && restart != nil {
				go restart()
			}
			return nil
		},
		Now: func() time.Time { return s.now }, Pause: time.Millisecond, Within: 300 * time.Millisecond}
}

func (s *server) finish(id string, outcome work.Outcome) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.finished[id] = outcome
	select {
	case s.changed <- struct{}{}:
	default:
	}
	return nil
}

// awaitOutcome waits until the item id is finished, or within is up.
func (s *server) awaitOutcome(id string, within time.Duration) (work.Outcome, bool) {
	deadline := time.After(within)
	for {
		if outcome, ok := s.outcome(id); ok {
			return outcome, true
		}
		select {
		case <-s.changed:
		case <-deadline:
			return s.outcome(id)
		}
	}
}

func (s *server) outcome(id string) (work.Outcome, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	outcome, ok := s.finished[id]
	return outcome, ok
}

func digestOf(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// release signs a release of version listing artifacts.
func (s *server) release(version string, artifacts map[string]release.Artifact) (string, string) {
	manifest, err := json.Marshal(release.Manifest{Version: version, Artifacts: artifacts})
	if err != nil {
		s.t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(manifest), base64.StdEncoding.EncodeToString(ed25519.Sign(s.private, manifest))
}

// update is the work item for Agent 0.63.0, whose release lists it.
func (s *server) update() *v1.Update {
	artifact := release.Artifact{Component: "compute", Architecture: "amd64", Version: "0.63.0",
		SHA256: digestOf(newBinary), Size: int64(len(newBinary))}
	manifest, signature := s.release("0.63.0", map[string]release.Artifact{"fastploy-agent-linux-amd64": artifact})
	return &v1.Update{Release: manifest, ReleaseSignature: signature, Version: artifact.Version,
		SHA256: artifact.SHA256, Size: artifact.Size}
}

func execute(u *Updater, update *v1.Update) work.Outcome {
	return u.Execute(context.Background(), v1.Work{ID: workID, Kind: v1.KindUpdate}, update)
}

func (s *server) read(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return string(data)
}

func TestAReleaseTheKeyDoesNotVouchForIsRefusedWithoutDownload(t *testing.T) {
	s := newServer(t)
	cases := map[string]func(*v1.Update){
		"unsigned":             func(u *v1.Update) { u.ReleaseSignature = "" },
		"forged":               func(u *v1.Update) { u.ReleaseSignature = base64.StdEncoding.EncodeToString(make([]byte, 64)) },
		"another binary":       func(u *v1.Update) { u.SHA256 = strings.Repeat("0", 64) },
		"another size":         func(u *v1.Update) { u.Size++ },
		"another version":      func(u *v1.Update) { u.Version = "0.64.0" },
		"another architecture": nil,
	}
	for name, mutate := range cases {
		update := s.update()
		agent := s.agent("0.62.0")
		if mutate != nil {
			mutate(update)
		} else {
			agent.Architecture = "arm64"
		}
		outcome := execute(agent, update)
		if outcome.State != v1.ResultFailed || !strings.HasSuffix(outcome.Error, "so this Server refused it") {
			t.Errorf("%s: %+v", name, outcome)
		}
	}
	if len(s.fetched) != 0 || len(s.commands) != 0 {
		t.Fatalf("downloaded %v, ran %v", s.fetched, s.commands)
	}
	if _, err := os.Stat(s.paths.Directory); !os.IsNotExist(err) {
		t.Fatal("a refused update left files")
	}
}

func TestAnOlderAgentIsRefusedWithoutDownloadAndTheSameOneSucceeds(t *testing.T) {
	s := newServer(t)
	if outcome := execute(s.agent("0.64.0"), s.update()); outcome.State != v1.ResultFailed ||
		outcome.Error != "Agent 0.63.0 is older than the running 0.64.0, so this Server refused it" {
		t.Fatalf("older: %+v", outcome)
	}
	if outcome := execute(s.agent("0.63.0"), s.update()); outcome.State != v1.ResultSucceeded ||
		outcome.Output != "Agent 0.63.0 runs already." {
		t.Fatalf("same: %+v", outcome)
	}
	if len(s.fetched) != 0 {
		t.Fatalf("downloaded %v", s.fetched)
	}
}

func TestAValidUpdateIsStagedAndHandedToItsSupervisor(t *testing.T) {
	s := newServer(t)
	agent := s.agent("0.62.0")
	if outcome := execute(agent, s.update()); outcome.State != v1.ResultRunning {
		t.Fatalf("%+v", outcome)
	}
	if s.read(agent.next()) != string(newBinary) || s.read(agent.previous()) != string(oldBinary) ||
		s.read(s.paths.Binary) != string(oldBinary) {
		t.Fatal("not staged beside the live Agent")
	}
	state, err := agent.ReadState()
	if err != nil || state.Phase != PhaseStaged || state.WorkID != workID || state.Previous != "0.62.0" {
		t.Fatalf("state %+v %v", state, err)
	}
	if !slices.Equal(s.commands, []string{"start --no-block fastploy-agent-update@0.63.0.service"}) {
		t.Fatalf("ran %v", s.commands)
	}
	if !agent.Held(work.Entry{Work: v1.Work{ID: workID}}) || agent.Held(work.Entry{Work: v1.Work{ID: "other"}}) {
		t.Fatal("holds the wrong item")
	}
	// A second update waits for this one.
	if outcome := execute(agent, s.update()); outcome.State != v1.ResultFailed ||
		!strings.Contains(outcome.Error, "another Agent update is completing") {
		t.Fatalf("second: %+v", outcome)
	}
}

func TestAStartingAgentRemovesTheCopiesACrashLeft(t *testing.T) {
	s := newServer(t)
	if err := os.MkdirAll(s.paths.Directory, 0o700); err != nil {
		t.Fatal(err)
	}
	left := []string{filepath.Join(filepath.Dir(s.paths.Binary), ".update-1"), filepath.Join(s.paths.Directory, ".update-2")}
	for _, path := range append([]string{s.paths.previous()}, left...) {
		if err := os.WriteFile(path, oldBinary, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.agent("0.62.0").Resume(t.Context(), s.finish); err != nil {
		t.Fatal(err)
	}
	for _, path := range left {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s stays: %v", path, err)
		}
	}
	for _, path := range []string{s.paths.Binary, s.paths.previous()} {
		if _, err := os.Stat(path); err != nil {
			t.Error(err)
		}
	}
}

func TestADownloadIsRetriedButAChangedBinaryFailsAtOnce(t *testing.T) {
	s := newServer(t)
	target := "/v1/releases/0.63.0/fastploy-agent-linux-amd64"
	delete(s.files, target)
	agent := s.agent("0.62.0")
	agent.Download = func(ctx context.Context, wanted string, limit int64) ([]byte, error) {
		s.fetched = append(s.fetched, wanted)
		if len(s.fetched) < downloadTries {
			return nil, errors.New("the control plane answered 503")
		}
		return newBinary, nil
	}
	if outcome := execute(agent, s.update()); outcome.State != v1.ResultRunning || len(s.fetched) != downloadTries {
		t.Fatalf("%+v after %d downloads", outcome, len(s.fetched))
	}

	s = newServer(t)
	s.files[target] = []byte("#!/bin/sh\necho 0.63.1\n")
	if outcome := execute(s.agent("0.62.0"), s.update()); outcome.State != v1.ResultFailed ||
		outcome.Error != errIntegrity.Error() || len(s.fetched) != 1 {
		t.Fatalf("%+v after %v", outcome, s.fetched)
	}
	if state, _ := s.agent("0.62.0").ReadState(); state != nil || len(s.commands) != 0 {
		t.Fatal("a changed binary was staged")
	}

	s = newServer(t)
	delete(s.files, target)
	if outcome := execute(s.agent("0.62.0"), s.update()); outcome.State != v1.ResultFailed ||
		!strings.Contains(outcome.Error, "was not downloaded") || len(s.fetched) != downloadTries {
		t.Fatalf("%+v after %v", outcome, s.fetched)
	}
}

func TestAnUpdateWhoseSupervisorCannotStartFailsAndLeavesNothing(t *testing.T) {
	s := newServer(t)
	s.failStart = errors.New("Unit fastploy-agent-update@.service not found.")
	agent := s.agent("0.62.0")
	if outcome := execute(agent, s.update()); outcome.State != v1.ResultFailed ||
		!strings.Contains(outcome.Error, "could not start") {
		t.Fatalf("%+v", outcome)
	}
	if state, _ := agent.ReadState(); state != nil || s.read(agent.next()) != "" {
		t.Fatal("left the update behind")
	}
}

// confirmingAgent stands for the new Agent's start: it confirms the update through how.
func (s *server) confirmingAgent(how string) func() {
	return func() {
		agent := s.agent("0.63.0")
		pending, err := agent.Resume(context.Background(), s.finish)
		if err != nil || pending == nil {
			s.t.Errorf("the new Agent found %+v, %v", pending, err)
			return
		}
		if err := agent.Confirm(*pending, how, s.finish); err != nil {
			s.t.Error(err)
		}
	}
}

func TestANewAgentThatConfirmsKeepsRunning(t *testing.T) {
	for _, how := range []string{"the session", "HTTPS"} {
		t.Run(how, func(t *testing.T) {
			s := newServer(t)
			old := s.agent("0.62.0")
			if outcome := execute(old, s.update()); outcome.State != v1.ResultRunning {
				t.Fatalf("%+v", outcome)
			}
			s.onRestart = s.confirmingAgent(how)
			if err := old.Supervise(context.Background(), "0.63.0"); err != nil {
				t.Fatal(err)
			}
			// The supervisor ends at the confirmation; the new Agent finishes the item right after.
			outcome, ok := s.awaitOutcome(workID, 2*time.Second)
			if !ok || outcome.State != v1.ResultSucceeded || outcome.Output != "Agent 0.63.0 confirmed through "+how+"." {
				t.Fatalf("%+v", outcome)
			}
			if s.read(s.paths.Binary) != string(newBinary) || s.read(old.next()) != "" {
				t.Fatal("the new Agent is not the live one")
			}
			if state, _ := old.ReadState(); state != nil {
				t.Fatalf("the update is still under way: %+v", state)
			}
			s.mu.Lock()
			defer s.mu.Unlock()
			// The new Agent starts its supervisor too, which a running one ignores and one gone after a reboot needs.
			if !slices.Equal(s.commands[1:], []string{"restart fastploy-agent.service",
				"start --no-block fastploy-agent-update@0.63.0.service"}) {
				t.Fatalf("ran %v", s.commands)
			}
		})
	}
}

func TestANewAgentThatNeverConfirmsIsRolledBackAndReportedSo(t *testing.T) {
	s := newServer(t)
	old := s.agent("0.62.0")
	if outcome := execute(old, s.update()); outcome.State != v1.ResultRunning {
		t.Fatalf("%+v", outcome)
	}
	started := time.Now()
	if err := old.Supervise(context.Background(), "0.63.0"); err != nil {
		t.Fatal(err)
	}
	if waited := time.Since(started); waited < old.Within {
		t.Fatalf("rolled back after %s", waited)
	}
	if s.read(s.paths.Binary) != string(oldBinary) {
		t.Fatal("the previous Agent is not restored")
	}
	// The rollback clears the failures the new Agent left on its unit before it restarts the previous one.
	if !slices.Equal(s.commands[1:], []string{"restart fastploy-agent.service", "reset-failed fastploy-agent.service",
		"restart fastploy-agent.service"}) {
		t.Fatalf("ran %v", s.commands)
	}
	// The restored Agent starts and reports the rollback with its reason.
	pending, err := s.agent("0.62.0").Resume(context.Background(), s.finish)
	if err != nil || pending != nil {
		t.Fatalf("%+v %v", pending, err)
	}
	outcome, _ := s.outcome(workID)
	if outcome.State != v1.ResultRolledBack || outcome.Error != "Agent 0.63.0 did not confirm within 0 seconds, so Agent 0.62.0 was restored." {
		t.Fatalf("%+v", outcome)
	}
	if state, _ := old.ReadState(); state != nil {
		t.Fatal("the rolled-back update is still recorded")
	}
}

func TestANewAgentThatKeepsCrashingIsRolledBackBeforeItsTimeIsUp(t *testing.T) {
	s := newServer(t)
	old := s.agent("0.62.0")
	old.Within = time.Hour
	crashes := 0
	old.Crashes = func(context.Context) int { crashes++; return crashes }
	if outcome := execute(old, s.update()); outcome.State != v1.ResultRunning {
		t.Fatalf("%+v", outcome)
	}
	if err := old.Supervise(context.Background(), "0.63.0"); err != nil {
		t.Fatal(err)
	}
	if crashes != CrashesBeforeRollback || s.read(s.paths.Binary) != string(oldBinary) {
		t.Fatalf("after %d crashes the Agent is %q", crashes, s.read(s.paths.Binary))
	}
	if _, err := s.agent("0.62.0").Resume(context.Background(), s.finish); err != nil {
		t.Fatal(err)
	}
	outcome, _ := s.outcome(workID)
	if outcome.State != v1.ResultRolledBack ||
		outcome.Error != "Agent 0.63.0 crashed 4 times as it started, so Agent 0.62.0 was restored." {
		t.Fatalf("%+v", outcome)
	}
}

func TestTheDefaultWaitIsNinetySeconds(t *testing.T) {
	if (&Updater{}).within() != 90*time.Second {
		t.Fatal(ConfirmWithin)
	}
}

func TestASupervisorRunAgainAfterARebootWaitsAnewAndRollsBack(t *testing.T) {
	s := newServer(t)
	old := s.agent("0.62.0")
	execute(old, s.update())
	// The swap happened, then the Server rebooted during the wait: the new Agent starts the supervisor again.
	swapped := s.now
	state, _ := old.ReadState()
	state.Phase, state.SwappedAt = PhaseSwapped, &swapped
	if err := old.writeState(*state); err != nil {
		t.Fatal(err)
	}
	if err := rename(old.next(), s.paths.Binary); err != nil {
		t.Fatal(err)
	}
	s.commands = nil
	pending, err := s.agent("0.63.0").Resume(context.Background(), s.finish)
	if err != nil || pending == nil || !slices.Equal(s.commands, []string{"start --no-block fastploy-agent-update@0.63.0.service"}) {
		t.Fatalf("%+v %v %v", pending, err, s.commands)
	}
	if err := old.Supervise(context.Background(), "0.63.0"); err != nil {
		t.Fatal(err)
	}
	if s.read(s.paths.Binary) != string(oldBinary) {
		t.Fatal("not rolled back")
	}
}

func TestResumeSettlesWhatAStoppedUpdateLeft(t *testing.T) {
	s := newServer(t)
	old := s.agent("0.62.0")
	execute(old, s.update())

	// The previous Agent restarted before its supervisor swapped: the update waits for it.
	if pending, err := old.Resume(context.Background(), s.finish); pending != nil || err != nil || len(s.finished) != 0 {
		t.Fatalf("%+v %v %v", pending, err, s.finished)
	}
	// Five minutes on, the supervisor never swapped it: the update fails.
	s.now = s.now.Add(staleStage + time.Second)
	if _, err := old.Resume(context.Background(), s.finish); err != nil {
		t.Fatal(err)
	}
	if outcome, _ := s.outcome(workID); outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, "did not start") {
		t.Fatalf("%+v", outcome)
	}

	// The supervisor restored the previous Agent but stopped before recording it.
	execute(old, s.update())
	state, _ := old.ReadState()
	state.Phase = PhaseSwapped
	_ = old.writeState(*state)
	if _, err := old.Resume(context.Background(), s.finish); err != nil {
		t.Fatal(err)
	}
	if outcome, _ := s.outcome(workID); outcome.State != v1.ResultRolledBack {
		t.Fatalf("%+v", outcome)
	}

	// The new Agent confirmed, then stopped before it finished the item.
	execute(old, s.update())
	state, _ = old.ReadState()
	state.Phase = PhaseSwapped
	_ = old.writeState(*state)
	if err := writeFile(old.confirmed("0.63.0"), []byte(workID), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writeFile(s.paths.Binary, newBinary, 0o755); err != nil {
		t.Fatal(err)
	}
	if pending, err := s.agent("0.63.0").Resume(context.Background(), s.finish); pending != nil || err != nil {
		t.Fatalf("%+v %v", pending, err)
	}
	if outcome, _ := s.outcome(workID); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	// The supervisor of a confirmed update has nothing left to do.
	if err := old.Supervise(context.Background(), "0.63.0"); err != nil {
		t.Fatal(err)
	}
	if pending, err := old.Resume(context.Background(), s.finish); pending != nil || err != nil {
		t.Fatalf("nothing pending: %+v %v", pending, err)
	}
}

// An update whose item the journal no longer holds has nothing left to report: the starting Agent forgets it rather
// than failing every start on it.
func TestResumeForgetsAnUpdateWhoseItemTheJournalNoLongerHolds(t *testing.T) {
	s := newServer(t)
	old := s.agent("0.62.0")
	execute(old, s.update())
	state, _ := old.ReadState()
	state.Phase, state.Reason = PhaseRolledBack, "Agent 0.63.0 did not confirm."
	if err := old.writeState(*state); err != nil {
		t.Fatal(err)
	}
	missing := func(id string, _ work.Outcome) error {
		return fmt.Errorf("work item %s is %w", id, work.ErrNotJournalled)
	}
	if pending, err := old.Resume(context.Background(), missing); pending != nil || err != nil {
		t.Fatalf("%+v %v", pending, err)
	}
	if state, err := old.ReadState(); state != nil || err != nil {
		t.Fatalf("the update is still recorded: %+v %v", state, err)
	}
	// Any other failure to finish the item keeps the update, for the next start to report.
	execute(old, s.update())
	state, _ = old.ReadState()
	state.Phase = PhaseRolledBack
	_ = old.writeState(*state)
	broken := func(string, work.Outcome) error { return errors.New("the journal cannot be written") }
	if _, err := old.Resume(context.Background(), broken); err == nil {
		t.Fatal("resumed past a journal that cannot be written")
	}
	if state, _ := old.ReadState(); state == nil {
		t.Fatal("the update was forgotten")
	}
}

func TestTheUnitRunsTheSupervisorFromThePreviousBinary(t *testing.T) {
	if !strings.Contains(string(Unit), "ExecStart=/var/lib/fastploy/agent/fastploy-agent.previous supervise-update %i") ||
		SystemPaths().previous() != "/var/lib/fastploy/agent/fastploy-agent.previous" {
		t.Fatalf("%s", Unit)
	}
}

func TestANewAgentThatCannotBeRestartedIsRolledBackAtOnce(t *testing.T) {
	s := newServer(t)
	s.fail = map[string]error{"restart fastploy-agent.service": errors.New("Job for fastploy-agent.service failed.")}
	old := s.agent("0.62.0")
	old.Within = time.Hour
	execute(old, s.update())
	if err := old.Supervise(context.Background(), "0.63.0"); err == nil || !strings.Contains(err.Error(), "failed") {
		t.Fatalf("supervise: %v", err)
	}
	state, _ := old.ReadState()
	if s.read(s.paths.Binary) != string(oldBinary) || state == nil || state.Phase != PhaseRolledBack ||
		!strings.Contains(state.Reason, "could not be started") {
		t.Fatalf("state %+v", state)
	}
}

// A supervisor whose restart of the restored Agent failed exits with the error; systemd runs it again, and that run
// starts the restored Agent rather than finding the update rolled back and ending with nothing running.
func TestASupervisorRunAgainAfterTheRollbackStartsTheRestoredAgent(t *testing.T) {
	s := newServer(t)
	s.fail = map[string]error{"restart fastploy-agent.service": errors.New("Job for fastploy-agent.service failed.")}
	old := s.agent("0.62.0")
	old.Within = time.Hour
	execute(old, s.update())
	if err := old.Supervise(context.Background(), "0.63.0"); err == nil {
		t.Fatal("the supervisor did not fail")
	}
	s.mu.Lock()
	s.fail, s.commands = nil, nil
	s.mu.Unlock()
	if err := old.Supervise(context.Background(), "0.63.0"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(s.commands, []string{"reset-failed fastploy-agent.service", "restart fastploy-agent.service"}) {
		t.Fatalf("ran %v", s.commands)
	}
	if state, _ := old.ReadState(); state == nil || state.Phase != PhaseRolledBack || s.read(s.paths.Binary) != string(oldBinary) {
		t.Fatalf("state %+v", state)
	}
	// Another update's supervisor has nothing to start.
	s.commands = nil
	if err := old.Supervise(context.Background(), "0.64.0"); err != nil || len(s.commands) != 0 {
		t.Fatalf("%v ran %v", err, s.commands)
	}
}

// A confirmation that comes as the 90 seconds end either wins, and the new Agent stays, or loses to the rollback
// and is refused: never SUCCEEDED with the previous Agent live.
func TestAConfirmationAtTheDeadlineIsEitherKeptOrRefusedNeverBoth(t *testing.T) {
	for run := range 30 {
		s := newServer(t)
		old := s.agent("0.62.0")
		// The new Agent confirms as soon as it is started, while the supervisor's deadline runs out within 20 to 200 µs:
		// either may take the update's lock first.
		old.Within = time.Duration(1+run%10) * 20 * time.Microsecond
		execute(old, s.update())
		confirmed := make(chan error, 1)
		var once sync.Once
		// The rollback restarts the Agent too; only the first start confirms.
		s.onRestart = func() {
			once.Do(func() {
				confirmed <- s.agent("0.63.0").Confirm(Pending{WorkID: workID, Version: "0.63.0"}, "the session", s.finish)
			})
		}
		if err := old.Supervise(context.Background(), "0.63.0"); err != nil {
			t.Fatal(err)
		}
		err := <-confirmed
		outcome, finished := s.outcome(workID)
		live := s.read(s.paths.Binary)
		state, _ := old.ReadState()
		switch {
		case err == nil && finished && outcome.State == v1.ResultSucceeded && live == string(newBinary) && state == nil:
		case errors.Is(err, ErrRolledBack) && !finished && live == string(oldBinary) && state.Phase == PhaseRolledBack:
			if s.read(old.confirmed("0.63.0")) != "" {
				t.Fatalf("run %d: a refused confirmation left its file", run)
			}
		default:
			t.Fatalf("run %d: confirm %v, outcome %+v (%v), live %q, state %+v", run, err, outcome, finished, live, state)
		}
	}
}

// The confirmation of an earlier update to the same version does not confirm this one.
func TestAnOldConfirmationDoesNotConfirmANewUpdate(t *testing.T) {
	s := newServer(t)
	old := s.agent("0.62.0")
	if err := os.MkdirAll(s.paths.Directory, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writeFile(old.confirmed("0.63.0"), []byte("an earlier update\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	execute(old, s.update())
	if err := old.Supervise(context.Background(), "0.63.0"); err != nil {
		t.Fatal(err)
	}
	// The supervisor swapped the new Agent in, waited, and rolled it back: the old file confirmed nothing.
	if state, _ := old.ReadState(); s.read(s.paths.Binary) != string(oldBinary) || state == nil ||
		state.Phase != PhaseRolledBack {
		t.Fatalf("an old confirmation decided the update: state %+v", state)
	}
}

// A confirmation is refused once the previous Agent is live again.
func TestAConfirmationAfterTheRollbackIsRefused(t *testing.T) {
	s := newServer(t)
	old := s.agent("0.62.0")
	execute(old, s.update())
	if err := old.Supervise(context.Background(), "0.63.0"); err != nil {
		t.Fatal(err)
	}
	err := s.agent("0.63.0").Confirm(Pending{WorkID: workID, Version: "0.63.0"}, "HTTPS", s.finish)
	if !errors.Is(err, ErrRolledBack) {
		t.Fatalf("confirm: %v", err)
	}
	if _, finished := s.outcome(workID); finished {
		t.Fatal("a confirmation after the rollback finished the update")
	}
}

// /var may be another filesystem than /usr/local/bin, where a rename fails with EXDEV.
func TestTheSwapWorksAcrossFilesystems(t *testing.T) {
	previous := osRename.Load()
	t.Cleanup(func() { osRename.Store(previous) })
	acrossFilesystems := func(source, destination string) error {
		if filepath.Dir(source) != filepath.Dir(destination) {
			return &os.LinkError{Op: "rename", Old: source, New: destination, Err: syscall.EXDEV}
		}
		return (*previous)(source, destination)
	}
	osRename.Store(&acrossFilesystems)
	s := newServer(t)
	old := s.agent("0.62.0")
	execute(old, s.update())
	s.onRestart = s.confirmingAgent("the session")
	if err := old.Supervise(context.Background(), "0.63.0"); err != nil {
		t.Fatal(err)
	}
	if s.read(s.paths.Binary) != string(newBinary) || s.read(old.next()) != "" {
		t.Fatal("the new Agent was not swapped in")
	}
}

// The running Agent fails an update whose supervisor never swapped it, without waiting for its next start.
func TestTheRunningAgentFailsAStagedUpdateItsSupervisorNeverStarted(t *testing.T) {
	s := newServer(t)
	old := s.agent("0.62.0")
	execute(old, s.update())
	if err := old.SettleStale(s.finish); err != nil {
		t.Fatal(err)
	}
	if _, finished := s.outcome(workID); finished {
		t.Fatal("failed a fresh update")
	}
	s.now = s.now.Add(staleStage + time.Second)
	if err := old.SettleStale(s.finish); err != nil {
		t.Fatal(err)
	}
	if outcome, _ := s.outcome(workID); outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, "did not start") {
		t.Fatalf("%+v", outcome)
	}
	if state, _ := old.ReadState(); state != nil || s.read(old.next()) != "" {
		t.Fatal("the stale update is still staged")
	}
	// A supervisor that starts after that has nothing to swap.
	if err := old.Supervise(context.Background(), "0.63.0"); err != nil || s.read(s.paths.Binary) != string(oldBinary) {
		t.Fatalf("supervise %v", err)
	}
}

// After a power loss while staged, or swapped by a supervisor that stopped before it recorded the swap, the
// Agent that starts starts the supervisor again, which finishes the update.
func TestAStartingAgentStartsTheSupervisorOfAnUnfinishedUpdate(t *testing.T) {
	for _, live := range []string{"0.62.0", "0.63.0"} {
		s := newServer(t)
		old := s.agent("0.62.0")
		execute(old, s.update())
		if live == "0.63.0" {
			if err := writeFile(s.paths.Binary, newBinary, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		s.commands = nil
		if _, err := s.agent(live).Resume(context.Background(), s.finish); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(s.commands, []string{"start --no-block fastploy-agent-update@0.63.0.service"}) {
			t.Fatalf("Agent %s ran %v", live, s.commands)
		}
	}
}

func TestTheBootUnitStartsTheSupervisorOfThePendingUpdate(t *testing.T) {
	s := newServer(t)
	old := s.agent("0.62.0")
	if err := old.StartSupervisor(context.Background()); err != nil || len(s.commands) != 0 {
		t.Fatalf("without an update: %v %v", err, s.commands)
	}
	execute(old, s.update())
	s.commands = nil
	if err := old.StartSupervisor(context.Background()); err != nil ||
		!slices.Equal(s.commands, []string{"start --no-block fastploy-agent-update@0.63.0.service"}) {
		t.Fatalf("%v %v", err, s.commands)
	}
	if !strings.Contains(string(BootUnit), "ConditionPathExists=/var/lib/fastploy/agent/update.json") ||
		!strings.Contains(string(BootUnit), "WantedBy=multi-user.target") ||
		!strings.Contains(string(Unit), "Restart=on-failure") {
		t.Fatalf("units:\n%s\n%s", BootUnit, Unit)
	}
}

// An update whose state a power cut damaged is forgotten: the Agent that starts runs on, and takes the next update.
func TestResumeForgetsAnUpdateWhoseStateIsDamaged(t *testing.T) {
	for name, damaged := range map[string]string{"empty": "", "truncated": `{"workId":"0a1b`,
		"garbage": strings.Repeat("\x00", 64)} {
		t.Run(name, func(t *testing.T) {
			s := newServer(t)
			old := s.agent("0.62.0")
			execute(old, s.update())
			if err := os.WriteFile(old.state(), []byte(damaged), 0o600); err != nil {
				t.Fatal(err)
			}
			if pending, err := old.Resume(context.Background(), s.finish); pending != nil || err != nil {
				t.Fatalf("%+v %v", pending, err)
			}
			if state, err := old.ReadState(); state != nil || err != nil {
				t.Fatalf("the update is still recorded: %+v %v", state, err)
			}
			if outcome := execute(old, s.update()); outcome.State == v1.ResultFailed {
				t.Fatalf("the next update: %+v", outcome)
			}
		})
	}
}
