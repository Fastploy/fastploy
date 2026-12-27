// Package update is the Agent's signed self-update with a 90-second rollback. The running Agent
// checks the signed release, downloads its new binary over HTTPS and stages it; fastploy-agent-update@<version>.service
// swaps it in and restarts the Agent; the new Agent confirms through its session's welcome, or through
// POST /v1/installed when no session opens; without that confirmation within 90 seconds the supervisor restores the
// previous binary, and the Agent it restarted reports ROLLED_BACK. A session bug therefore never strands a Server.
package update

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/fastploy/fastploy/agent/internal/statefile"
)

// Unit is the systemd template fastploy-agent-update@.service, which install writes beside the Agent's own units.
//
//go:embed fastploy-agent-update@.service
var Unit []byte

// BootUnit is fastploy-agent-update-boot.service, which install writes and enables: after a reboot during an update it
// starts the update's supervisor again.
//
//go:embed fastploy-agent-update-boot.service
var BootUnit []byte

// BootUnitName is BootUnit's name, beside UnitPath.
const BootUnitName = "fastploy-agent-update-boot.service"

// UnitPath is where install writes Unit; the Agent names its update capability only once it is there.
const UnitPath = "/etc/systemd/system/fastploy-agent-update@.service"

// ConfirmWithin is how long a new Agent has to confirm before the supervisor restores the previous one.
const ConfirmWithin = 90 * time.Second

// CrashesBeforeRollback is how often a new Agent may crash before the supervisor restores the previous one at once.
// systemd starts it again after 5 seconds, so the previous one runs before the control plane, which declares a Server
// lost after 45 seconds of silence, takes its databases out of the private network.
const CrashesBeforeRollback = 4

// The phases of an update, in update.json.
const (
	// PhaseStaged: the new binary is next to the live one, and the supervisor was started.
	PhaseStaged = "staged"
	// PhaseSwapped: the new binary is live, and the supervisor waits for its confirmation.
	PhaseSwapped = "swapped"
	// PhaseRolledBack: the new Agent did not confirm, and the previous binary is live again.
	PhaseRolledBack = "rolledBack"
)

// State is update.json: the update under way, which outlives the Agent that started it.
type State struct {
	WorkID  string `json:"workId"`
	Version string `json:"version"`
	// SHA256 is the new binary's, which tells whether it is the live one.
	SHA256    string     `json:"sha256"`
	Previous  string     `json:"previous"`
	Phase     string     `json:"phase"`
	StagedAt  time.Time  `json:"stagedAt"`
	SwappedAt *time.Time `json:"swappedAt"`
	Reason    string     `json:"reason"`
}

// Paths are where the Agent and its update live.
type Paths struct {
	// Binary is the live Agent, /usr/local/bin/fastploy-agent.
	Binary string
	// Directory holds the staged and the previous binary, update.json and the confirmations, /var/lib/fastploy/agent.
	Directory string
}

// SystemPaths are the running Server's.
func SystemPaths() Paths {
	return Paths{Binary: "/usr/local/bin/fastploy-agent", Directory: "/var/lib/fastploy/agent"}
}

func (p Paths) next() string     { return filepath.Join(p.Directory, "fastploy-agent.next") }
func (p Paths) previous() string { return filepath.Join(p.Directory, "fastploy-agent.previous") }
func (p Paths) state() string    { return filepath.Join(p.Directory, "update.json") }

// confirmed is the file the new Agent writes once the control plane heard from it.
func (p Paths) confirmed(version string) string {
	return filepath.Join(p.Directory, "confirmed-"+version)
}

// UnitName is the supervisor's unit for an update to version.
func UnitName(version string) string { return "fastploy-agent-update@" + version + ".service" }

// ReadState returns the update under way, or nil.
func (p Paths) ReadState() (*State, error) {
	data, err := os.ReadFile(p.state())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var state State
	if err := json.Unmarshal(data, &state); err != nil {
		return nil, statefile.Damaged(p.state(), err)
	}
	return &state, nil
}

func (p Paths) writeState(state State) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return writeFile(p.state(), data, 0o600)
}

// isConfirmed says whether the new Agent of this update, and not one of an earlier update to the same version,
// confirmed.
func (p Paths) isConfirmed(state *State) bool {
	data, err := os.ReadFile(p.confirmed(state.Version))
	return err == nil && strings.TrimSpace(string(data)) == state.WorkID
}

func (p Paths) isLive(state *State) bool {
	data, err := os.ReadFile(p.Binary)
	sum := sha256.Sum256(data)
	return err == nil && hex.EncodeToString(sum[:]) == state.SHA256
}

// lock holds the update's lock, a flock on update.lock, which the supervisor's swap and its final decision and the
// new Agent's confirmation take, so a confirmation and a rollback never both happen. It returns the release.
func (p Paths) lock() (func(), error) {
	if err := os.MkdirAll(p.Directory, 0o700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(filepath.Join(p.Directory, "update.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX); err != nil {
		file.Close()
		return nil, err
	}
	return func() {
		_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
		file.Close()
	}, nil
}

// clear forgets the update and its staged binary; the previous binary stays for the next one to replace.
func (p Paths) clear() error {
	for _, path := range []string{p.state(), p.next()} {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// temporaryPrefix starts the name a file has while writeFile writes it.
const temporaryPrefix = ".update-"

// removeUnfinished deletes the files a crash kept writeFile from renaming, each up to the size of an Agent. It runs
// when the Agent starts: the supervisor writes only under the lock, and this Agent stages nothing before.
func (p Paths) removeUnfinished() error {
	unlock, err := p.lock()
	if err != nil {
		return err
	}
	defer unlock()
	var failed error
	for _, directory := range []string{filepath.Dir(p.Binary), p.Directory} {
		unfinished, err := filepath.Glob(filepath.Join(directory, temporaryPrefix+"*"))
		failed = errors.Join(failed, err)
		for _, path := range unfinished {
			failed = errors.Join(failed, os.Remove(path))
		}
	}
	return failed
}

// writeFile replaces path with data, synced to disk before it is renamed into place, and the directory synced after.
func writeFile(path string, data []byte, mode os.FileMode) error {
	file, err := os.CreateTemp(filepath.Dir(path), temporaryPrefix)
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	err = file.Chmod(mode)
	if err == nil {
		_, err = file.Write(data)
	}
	if err == nil {
		err = file.Sync()
	}
	if closed := file.Close(); err == nil {
		err = closed
	}
	if err != nil {
		return err
	}
	return rename(file.Name(), path)
}

// osRename holds os.Rename; a test makes it fail across directories, as it does across filesystems.
var osRename atomic.Pointer[func(string, string) error]

func init() {
	rename := os.Rename
	osRename.Store(&rename)
}

// rename moves source over destination in one directory and syncs it, so the move survives a crash.
func rename(source, destination string) error {
	if err := (*osRename.Load())(source, destination); err != nil {
		return err
	}
	directory, err := os.Open(filepath.Dir(destination))
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

// copyFile replaces destination with source's bytes and mode bits.
func copyFile(source, destination string, mode os.FileMode) error {
	data, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	return writeFile(destination, data, mode)
}
