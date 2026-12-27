// Package work runs the control plane's work items on a Server. Every item is journalled before it is answered, so an
// item delivered twice runs once: the journal answers the second delivery with the state of the first. Each result is
// sent until the control plane acknowledges it, again after a restart.
package work

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// workID is the one spelling of a work ID the journal names a file after.
var workID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Entry is one work item's journal file: the item as it arrived and the last state of its last attempt.
type Entry struct {
	Work    v1.Work `json:"work"`
	Attempt int     `json:"attempt"`
	State   string  `json:"state"`
	// Started says the attempt began to run. An entry RUNNING and started when the Agent starts was interrupted.
	Started bool `json:"started"`
	// Launched says the program a handed-over item runs may have started (Runner.Launching): it never starts again.
	Launched bool `json:"launched,omitempty"`
	// Ended is how a handed-over item ended while what it left is removed (Runner.Ending); the item stays RUNNING
	// until Runner.Finish.
	Ended  *Ending         `json:"ended,omitempty"`
	Output *string         `json:"output"`
	Error  *string         `json:"error"`
	Data   json.RawMessage `json:"data"`
	// Boot is the boot an item was journalled RESTARTING in (Runner.Restarting): an Agent that starts in another one
	// knows the Server restarted.
	Boot string `json:"boot,omitempty"`
	// Acknowledged is the attempt and state ("2:SUCCEEDED") the control plane last accepted, "" for none.
	Acknowledged string `json:"acknowledged"`
	// AcceptedAt is when the item arrived; work a stopped Agent left runs again in this order.
	AcceptedAt time.Time `json:"acceptedAt"`
	UpdatedAt  time.Time `json:"updatedAt"`
}

// Ending is an Outcome as the journal keeps it.
type Ending struct {
	State  string          `json:"state"`
	Output *string         `json:"output"`
	Error  *string         `json:"error"`
	Data   json.RawMessage `json:"data"`
}

// Outcome is the ending as Runner.Finish takes it.
func (e Ending) Outcome() Outcome {
	outcome := Outcome{State: e.State, Data: e.Data}
	if e.Output != nil {
		outcome.Output = *e.Output
	}
	if e.Error != nil {
		outcome.Error = *e.Error
	}
	return outcome
}

// arrival is when the entry's item arrived, or its last update for an entry without AcceptedAt.
func (e Entry) arrival() time.Time {
	if e.AcceptedAt.IsZero() {
		return e.UpdatedAt
	}
	return e.AcceptedAt
}

// Result is the entry as protocol 1's result (result.json).
func (e Entry) Result() v1.Result {
	data := e.Data
	if len(data) == 0 {
		data = json.RawMessage("null")
	}
	return v1.Result{WorkID: e.Work.ID, Attempt: e.Attempt, State: e.State, Output: e.Output, Error: e.Error, Data: data}
}

// Final says the item reached a state no attempt changes again.
func (e Entry) Final() bool {
	return e.State == v1.ResultSucceeded || e.State == v1.ResultFailed || e.State == v1.ResultRolledBack
}

func (e Entry) stateKey() string { return strconv.Itoa(e.Attempt) + ":" + e.State }

// acknowledged says the control plane accepted the entry's current state.
func (e Entry) acknowledged() bool { return e.Acknowledged == e.stateKey() }

// settle drops the payload of an item that ended and whose result the control plane has: a second delivery is answered
// with the result, and a week of documents would otherwise stay in the Agent's memory.
func (e *Entry) settle() {
	if e.Final() && e.acknowledged() {
		e.Work.Payload = nil
	}
}

// Journal is the directory of entries, one file per work ID, each replaced whole and synced to disk before the
// Agent acts on it or answers for it.
type Journal struct {
	directory string
	mu        sync.Mutex
	entries   map[string]Entry
}

// OpenJournal reads the journal in directory, creating it (0700) when it is missing. It deletes the temporary files
// a crash left, and sets aside, as <id>.corrupt, an entry it cannot read: one bad file must not keep the Agent from
// starting. The control plane sends that item again if it still wants it, and only a document runs then (Damaged).
func OpenJournal(directory string) (*Journal, error) {
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return nil, err
	}
	leftovers, err := filepath.Glob(filepath.Join(directory, ".entry-*"))
	if err != nil {
		return nil, err
	}
	for _, leftover := range leftovers {
		if err := os.Remove(leftover); err != nil {
			slog.Warn("a temporary journal file was not deleted", "file", leftover, "error", err)
		}
	}
	names, err := filepath.Glob(filepath.Join(directory, "*.json"))
	if err != nil {
		return nil, err
	}
	journal := &Journal{directory: directory, entries: map[string]Entry{}}
	for _, name := range names {
		id := strings.TrimSuffix(filepath.Base(name), ".json")
		if !workID.MatchString(id) {
			continue
		}
		data, err := os.ReadFile(name)
		if err != nil {
			return nil, err
		}
		var entry Entry
		if err := json.Unmarshal(data, &entry); err != nil || entry.Work.ID != id {
			setAside(directory, id, err)
			continue
		}
		entry.settle()
		journal.entries[id] = entry
	}
	return journal, nil
}

// Damaged says the item's entry was set aside, so whether it ran is unknown.
func (j *Journal) Damaged(id string) bool {
	_, err := os.Lstat(filepath.Join(j.directory, id+".corrupt"))
	return err == nil
}

// Get returns the entry of a work ID.
func (j *Journal) Get(id string) (Entry, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	entry, ok := j.entries[id]
	return entry, ok
}

// Entries returns every entry, in the order their items arrived.
func (j *Journal) Entries() []Entry {
	j.mu.Lock()
	defer j.mu.Unlock()
	entries := make([]Entry, 0, len(j.entries))
	for _, entry := range j.entries {
		entries = append(entries, entry)
	}
	slices.SortFunc(entries, func(a, b Entry) int {
		if c := a.arrival().Compare(b.arrival()); c != 0 {
			return c
		}
		return strings.Compare(a.Work.ID, b.Work.ID)
	})
	return entries
}

// Create journals a new item, or returns the entry it already has and false.
func (j *Journal) Create(entry Entry) (Entry, bool, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if existing, ok := j.entries[entry.Work.ID]; ok {
		return existing, false, nil
	}
	if err := j.write(entry); err != nil {
		return Entry{}, false, err
	}
	return entry, true, nil
}

// Update changes an entry under the journal's lock and writes it before anything else reads it.
func (j *Journal) Update(id string, change func(*Entry)) (Entry, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	entry, ok := j.entries[id]
	if !ok {
		return Entry{}, fmt.Errorf("no journal entry for work %s", id)
	}
	change(&entry)
	return entry, j.write(entry)
}

// Prune deletes the entries unchanged since before whose state the control plane acknowledged and that no longer
// run: finished, or RESTARTING before a reboot the control plane has since followed up.
func (j *Journal) Prune(before time.Time) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	var failed error
	for id, entry := range j.entries {
		if entry.State == v1.ResultRunning || !entry.acknowledged() || !entry.UpdatedAt.Before(before) {
			continue
		}
		if err := os.Remove(j.path(id)); err != nil && !errors.Is(err, os.ErrNotExist) {
			failed = errors.Join(failed, err)
			continue
		}
		delete(j.entries, id)
	}
	return failed
}

func (j *Journal) path(id string) string { return filepath.Join(j.directory, id+".json") }

// write replaces the entry's file with a synced copy, then syncs the directory, so a crash leaves the old file or the
// new one, never a torn one.
func (j *Journal) write(entry Entry) error {
	if !workID.MatchString(entry.Work.ID) {
		return fmt.Errorf("work ID %q is not a UUID", entry.Work.ID)
	}
	entry.settle()
	data, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	temporary, err := os.CreateTemp(j.directory, ".entry-*")
	if err != nil {
		return err
	}
	defer os.Remove(temporary.Name())
	if _, err := temporary.Write(data); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Chmod(0o600); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Sync(); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	if err := os.Rename(temporary.Name(), j.path(entry.Work.ID)); err != nil {
		return err
	}
	if err := syncDirectory(j.directory); err != nil {
		return err
	}
	j.entries[entry.Work.ID] = entry
	return nil
}

// setAside renames an entry the journal cannot read to <id>.corrupt.
func setAside(directory, id string, reason error) {
	if reason == nil {
		reason = errors.New("it names another work item")
	}
	slog.Error("a work journal entry is unreadable; it is set aside", "workId", id, "error", reason)
	if err := os.Rename(filepath.Join(directory, id+".json"), filepath.Join(directory, id+".corrupt")); err != nil {
		slog.Error("the unreadable work journal entry was not set aside", "workId", id, "error", err)
	}
}

func syncDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

// Delivered says whether the control plane accepted the final state of work item id, read from the journal in
// directory: another process may read it, as `fastploy-agent uninstall --finalize` does before it removes the
// journal. An item the journal does not hold is not delivered.
func Delivered(directory, id string) (bool, error) {
	if !workID.MatchString(id) {
		return false, fmt.Errorf("%q is not a work ID", id)
	}
	data, err := os.ReadFile(filepath.Join(directory, id+".json"))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var entry Entry
	if err := json.Unmarshal(data, &entry); err != nil {
		return false, err
	}
	return entry.Final() && entry.acknowledged(), nil
}
