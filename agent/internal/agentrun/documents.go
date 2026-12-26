package agentrun

import (
	"errors"
	"io/fs"
	"os"
	"slices"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

// document is one the control plane sends and the Agent keeps on disk.
type document struct {
	kind v1.Kind
	path string
	// lost says whether the Server cannot use what the file holds.
	lost func() bool
}

// damaged is whether load cannot read its document.
func damaged[T any](load func() (T, error)) func() bool {
	return func() bool {
		_, err := load()
		return errors.Is(err, statefile.ErrDamaged)
	}
}

// documents watches the documents on disk for ones this Server lost, which the hello names, so the control plane
// sends them again at once instead of taking them for applied.
type documents struct {
	all []document

	mu   sync.Mutex
	read map[v1.Kind]reading
}

// reading is what a file held when it was last read: an unchanged one is not read again.
type reading struct {
	size     int64
	modified time.Time
	lost     bool
}

// lost are the kinds of the documents this Server lost, in the order of all.
func (d *documents) lost() []v1.Kind {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.read == nil {
		d.read = map[v1.Kind]reading{}
	}
	lost := []v1.Kind{}
	for _, document := range d.all {
		info, err := os.Stat(document.path)
		if errors.Is(err, fs.ErrNotExist) {
			delete(d.read, document.kind)
			continue
		}
		if err != nil {
			continue
		}
		last, known := d.read[document.kind]
		if !known || last.size != info.Size() || !last.modified.Equal(info.ModTime()) {
			last = reading{size: info.Size(), modified: info.ModTime(), lost: document.lost()}
			d.read[document.kind] = last
		}
		if last.lost {
			lost = append(lost, document.kind)
		}
	}
	return lost
}

// said is what the last hello told of the Server, so a session whose hello is out of date can end.
type said struct {
	mu           sync.Mutex
	capabilities []v1.Capability
	lost         []v1.Kind
	upgraded     bool
}

// say records what a hello names, before the hello reads the Server's facts: a runtime upgraded in between is news again.
func (s *said) say(capabilities []v1.Capability, lost []v1.Kind) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.capabilities, s.lost, s.upgraded = capabilities, lost, false
}

// runtimeUpgraded records that containerd is another version than the last hello named.
func (s *said) runtimeUpgraded() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.upgraded = true
}

// stale says whether the next hello would name another runtime, other capabilities, or a lost document the last one did
// not name. One that arrived since is no news: the control plane sent it.
func (s *said) stale(capabilities []v1.Capability, lost []v1.Kind) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.upgraded || !slices.Equal(capabilities, s.capabilities) ||
		slices.ContainsFunc(lost, func(kind v1.Kind) bool { return !slices.Contains(s.lost, kind) })
}
