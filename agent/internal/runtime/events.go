package runtime

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

const (
	// JournalMaxEvents and JournalMaxAge cap the events the journal keeps unacknowledged: past either, the oldest go,
	// and the next report is a snapshot.
	JournalMaxEvents = 50_000
	JournalMaxAge    = 24 * time.Hour
	// rewriteSlack is how many lines the events file may hold beyond the events the journal keeps before it is
	// rewritten without them.
	rewriteSlack = 1024
)

// Journal is the Agent's event journal: each change of a Replica's container, numbered within the journal's epoch, kept
// on disk until the control plane acknowledged it, so neither an Agent restart nor a lost answer loses or repeats one.
// Directory/journal.json holds the epoch, the last sequence the control plane acknowledged and the containers' state at
// it; Directory/events.jsonl holds the events after it, one per line, each synced before the journal hands it on. A
// journal that cannot be read starts a new epoch, which the control plane answers with 409, and the Agent sends a
// snapshot.
type Journal struct {
	Directory string
	Now       func() time.Time
	// MaxEvents and MaxAge cap the unacknowledged events; JournalMaxEvents and JournalMaxAge when zero.
	MaxEvents int
	MaxAge    time.Duration

	mu         sync.Mutex
	epoch      string
	last       int64
	acked      int64
	ackedState map[string]v1.ContainerStatus
	state      map[string]v1.ContainerStatus
	events     []v1.RuntimeEvent
	lines      int
	// lost is set when the cap dropped events the control plane never acknowledged: only a snapshot catches it up.
	lost bool
	file *os.File
	wake chan struct{}
}

// journalHeader is journal.json.
type journalHeader struct {
	Epoch string               `json:"epoch"`
	Acked int64                `json:"acked"`
	State []v1.ContainerStatus `json:"state"`
}

// OpenJournal opens the journal in directory, or starts one with a new epoch.
func OpenJournal(directory string, now func() time.Time) (*Journal, error) {
	if now == nil {
		now = time.Now
	}
	j := &Journal{Directory: directory, Now: now, wake: make(chan struct{}, 1)}
	return j, j.open()
}

func (j *Journal) open() error {
	if err := os.MkdirAll(j.Directory, 0o700); err != nil {
		return err
	}
	header, err := j.readHeader()
	if err != nil {
		if header, err = j.start(); err != nil {
			return err
		}
	}
	j.epoch, j.acked, j.last = header.Epoch, header.Acked, header.Acked
	j.ackedState = stateOf(header.State)
	j.state = stateOf(header.State)
	j.events = nil
	events, err := j.readEvents()
	if err != nil {
		return err
	}
	for _, event := range events {
		j.add(event)
	}
	if len(j.events) > 0 && j.events[0].Sequence != j.acked+1 {
		j.lost = true
	}
	j.trim()
	if err := j.rewrite(); err != nil {
		return err
	}
	file, err := os.OpenFile(j.eventsPath(), os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	j.file = file
	return err
}

func (j *Journal) headerPath() string { return filepath.Join(j.Directory, "journal.json") }
func (j *Journal) eventsPath() string { return filepath.Join(j.Directory, "events.jsonl") }

func (j *Journal) readHeader() (journalHeader, error) {
	var header journalHeader
	data, err := os.ReadFile(j.headerPath())
	if err != nil {
		return header, err
	}
	if err := v1.Decode(data, &header); err != nil || len(header.Epoch) != 32 || header.Acked < 0 {
		return header, fmt.Errorf("%s cannot be read", j.headerPath())
	}
	return header, nil
}

func (j *Journal) start() (journalHeader, error) {
	epoch := make([]byte, 16)
	if _, err := rand.Read(epoch); err != nil {
		return journalHeader{}, err
	}
	header := journalHeader{Epoch: hex.EncodeToString(epoch), State: []v1.ContainerStatus{}}
	if err := writeHeader(j.headerPath(), header); err != nil {
		return header, err
	}
	if err := os.Remove(j.eventsPath()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return header, err
	}
	return header, nil
}

func writeHeader(path string, header journalHeader) error {
	data, err := v1.Encode(header)
	if err != nil {
		return err
	}
	return statefile.Write(path, data, 0o600)
}

// readEvents reads the events after the acknowledged sequence, in order. A line a crash cut short ends the file, and
// so does an event out of order.
func (j *Journal) readEvents() ([]v1.RuntimeEvent, error) {
	file, err := os.Open(j.eventsPath())
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var events []v1.RuntimeEvent
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64*1024), 1<<20)
	previous := int64(0)
	for scanner.Scan() {
		var event v1.RuntimeEvent
		if err := v1.Decode(scanner.Bytes(), &event); err != nil || (previous > 0 && event.Sequence != previous+1) {
			break
		}
		previous = event.Sequence
		if event.Sequence > j.acked {
			events = append(events, event)
		}
	}
	return events, nil
}

// add takes an event into memory: the state and the unacknowledged events.
func (j *Journal) add(event v1.RuntimeEvent) {
	applyEvent(j.state, event)
	j.events = append(j.events, event)
	j.last = event.Sequence
	j.lines++
}

func applyEvent(state map[string]v1.ContainerStatus, event v1.RuntimeEvent) {
	if event.Container == nil {
		delete(state, event.Replica)
		return
	}
	state[event.Replica] = *event.Container
}

func stateOf(containers []v1.ContainerStatus) map[string]v1.ContainerStatus {
	state := make(map[string]v1.ContainerStatus, len(containers))
	for _, container := range containers {
		state[container.ID] = container
	}
	return state
}

// trim drops the oldest unacknowledged events past the cap; the next report is then a snapshot.
func (j *Journal) trim() {
	maxEvents, maxAge := j.MaxEvents, j.MaxAge
	if maxEvents == 0 {
		maxEvents = JournalMaxEvents
	}
	if maxAge == 0 {
		maxAge = JournalMaxAge
	}
	oldest := j.Now().Add(-maxAge)
	drop := 0
	for drop < len(j.events) && (len(j.events)-drop > maxEvents || j.events[drop].At.Before(oldest)) {
		drop++
	}
	if drop > 0 {
		j.events = slices.Delete(j.events, 0, drop)
		j.lost = true
	}
}

// rewrite writes the events file anew with the events the journal keeps.
func (j *Journal) rewrite() error {
	var data bytes.Buffer
	for _, event := range j.events {
		line, err := v1.Encode(event)
		if err != nil {
			return err
		}
		data.Write(line)
		data.WriteByte('\n')
	}
	if err := statefile.Write(j.eventsPath(), data.Bytes(), 0o600); err != nil {
		return err
	}
	j.lines = len(j.events)
	if j.file == nil {
		return nil
	}
	// The open file is the one renamed over: appends go to the new one.
	_ = j.file.Close()
	file, err := os.OpenFile(j.eventsPath(), os.O_WRONLY|os.O_APPEND, 0o600)
	j.file = file
	return err
}

// Close closes the events file.
func (j *Journal) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.file == nil {
		return nil
	}
	err := j.file.Close()
	j.file = nil
	return err
}

// Wakeups receives once after each event the journal keeps, for the reporter.
func (j *Journal) Wakeups() <-chan struct{} { return j.wake }

// Record keeps a Replica's container state, or its removal (nil), as the next event, when it differs from the state
// the journal holds; it answers whether it did. The event is on disk when Record returns.
func (j *Journal) Record(replica string, container *v1.ContainerStatus) (bool, error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	current, known := j.state[replica]
	if container == nil && !known || container != nil && known && sameStatus(current, *container) {
		return false, nil
	}
	event := v1.RuntimeEvent{Sequence: j.last + 1, At: j.Now().UTC(), Replica: replica, Container: container}
	line, err := v1.Encode(event)
	if err != nil {
		return false, err
	}
	if j.file == nil {
		return false, errors.New("the event journal is closed")
	}
	if _, err := j.file.Write(append(line, '\n')); err != nil {
		return false, err
	}
	if err := j.file.Sync(); err != nil {
		return false, err
	}
	j.add(event)
	j.trim()
	if j.lines > len(j.events)+rewriteSlack {
		if err := j.rewrite(); err != nil {
			return true, err
		}
	}
	select {
	case j.wake <- struct{}{}:
	default:
	}
	return true, nil
}

func sameStatus(a, b v1.ContainerStatus) bool {
	left, errLeft := json.Marshal(a)
	right, errRight := json.Marshal(b)
	return errLeft == nil && errRight == nil && bytes.Equal(left, right)
}

// Batch is the unacknowledged events from the oldest, at most max, with the digest of the state after the last.
type Batch struct {
	Epoch  string
	Events []v1.RuntimeEvent
	Digest string
	// Lost says the cap dropped events the control plane never acknowledged: send a snapshot instead.
	Lost bool
}

// Next answers the next batch of events to send.
func (j *Journal) Next(max int) Batch {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.lost {
		return Batch{Epoch: j.epoch, Lost: true}
	}
	events := slices.Clone(j.events[:min(max, len(j.events))])
	state := cloneState(j.ackedState)
	for _, event := range events {
		applyEvent(state, event)
	}
	return Batch{Epoch: j.epoch, Events: events, Digest: Digest(state)}
}

// Snapshot is the journal's whole state at a sequence.
type Snapshot struct {
	Epoch      string
	Sequence   int64
	Containers []v1.ContainerStatus
	Digest     string
}

// Snapshot answers the state at the last sequence.
func (j *Journal) Snapshot() Snapshot {
	j.mu.Lock()
	defer j.mu.Unlock()
	return Snapshot{Epoch: j.epoch, Sequence: j.last, Containers: sortedState(j.state), Digest: Digest(j.state)}
}

// Position is the epoch, the last sequence and the digest of the state at it, for a heartbeat.
func (j *Journal) Position() (string, int64, string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.epoch, j.last, Digest(j.state)
}

// Acknowledge forgets the events up to sequence, which the control plane applied.
func (j *Journal) Acknowledge(sequence int64) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if sequence <= j.acked || j.lost {
		return nil
	}
	drop := 0
	for drop < len(j.events) && j.events[drop].Sequence <= sequence {
		applyEvent(j.ackedState, j.events[drop])
		drop++
	}
	return j.acknowledged(sequence, drop)
}

// Known is a Replica's container as last recorded.
func (j *Journal) Known(replica string) (v1.ContainerStatus, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	status, ok := j.state[replica]
	return status, ok
}

// AcknowledgeSnapshot forgets the events up to the snapshot's sequence, whose state the control plane now holds.
func (j *Journal) AcknowledgeSnapshot(snapshot Snapshot) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if snapshot.Epoch != j.epoch || snapshot.Sequence < j.acked {
		return nil
	}
	drop := 0
	for drop < len(j.events) && j.events[drop].Sequence <= snapshot.Sequence {
		drop++
	}
	j.ackedState = stateOf(snapshot.Containers)
	j.lost = false
	return j.acknowledged(snapshot.Sequence, drop)
}

func (j *Journal) acknowledged(sequence int64, drop int) error {
	j.events = slices.Delete(j.events, 0, drop)
	j.acked = sequence
	if err := writeHeader(j.headerPath(), journalHeader{Epoch: j.epoch, Acked: sequence,
		State: sortedState(j.ackedState)}); err != nil {
		return err
	}
	return j.rewrite()
}

func cloneState(state map[string]v1.ContainerStatus) map[string]v1.ContainerStatus {
	clone := make(map[string]v1.ContainerStatus, len(state))
	for id, container := range state {
		clone[id] = container
	}
	return clone
}

func sortedState(state map[string]v1.ContainerStatus) []v1.ContainerStatus {
	containers := make([]v1.ContainerStatus, 0, len(state))
	for _, container := range state {
		containers = append(containers, container)
	}
	slices.SortFunc(containers, func(a, b v1.ContainerStatus) int { return strings.Compare(a.ID, b.ID) })
	return containers
}

// Digest is the SHA-256, in hex, of the containers' state in protocol 1's encoding, sorted by Replica: what a
// heartbeat compares with the digest the control plane stored with the sequence it applied.
func Digest(state map[string]v1.ContainerStatus) string {
	data, err := v1.Encode(sortedState(state))
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
