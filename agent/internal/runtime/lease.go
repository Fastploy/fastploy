package runtime

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

// The lease's numbers (the one place they are defined). H, the heartbeat that renews the lease, is heartbeatEvery.
const (
	// LeaseDuration (L) counts from the moment the Agent sent the heartbeat whose answer renewed it, so the Agent's
	// deadline always falls before the control plane's T0 + L.
	LeaseDuration = 90 * time.Second
	// ProbeEvery (P) bounds the mesh failsafe: once the lease expired, a takeover-set member's answer within the last P
	// keeps the Server's fenceable workloads running. The Agent probes every P/2 (probeRoundEvery), so answers come
	// well within P and one lost datagram is no silence.
	ProbeEvery = 10 * time.Second
	// probeRoundEvery is how often the Agent probes each member of its takeover set over wg0.
	probeRoundEvery = ProbeEvery / 2
	// answerWithin bounds how long after its probe an answer still vouches for the Server: the member then received
	// the probe no earlier than P/2 before the answer counted. The control plane relies on it: a Server unfenced past its
	// deadline D was heard by a member at or after D - P - P/2.
	answerWithin = ProbeEvery / 2
	// FenceGrace (G) is how long a fenced workload gets to stop after its stop signal before SIGKILL.
	FenceGrace = 30 * time.Second
	// leaseCheckEvery is how often the fence rule is evaluated between the events that change it.
	leaseCheckEvery = time.Second
)

// Lease is the Agent's side of the Server's lease and its mesh failsafe. It decides which fenceable workloads (Cron
// jobs with any Run in progress, Continuous PostgreSQL, volumes) may run:
//
//   - A probe answer that says a workload moved fences it at once, whatever the lease says, unless the applied
//     document gives the workload to this Server at a higher epoch: it came back since the move that member knows of.
//   - Once the lease expired, every workload the Server owns, but a volume, is fenced when its takeover set is
//     non-empty and no member answered a probe within the last P, an answer counting only within P/2 of its probe. A
//     one-Server Compute has an empty set and never fences. No Server takes a volume over by itself, so only a moved
//     answer fences one, and what keeps its data there runs on through a partition.
//   - A fenced workload stays fenced, across restarts and reboots, until a renewal names a workloads revision the
//     Agent then applied, holding the workload at an epoch no lower than any the Agent has seen.
//   - A workload never runs at an epoch below one the Agent has seen.
//   - Nothing fenceable runs while no network document is loaded: the takeover set is then unknown, and only a loaded
//     document that lists no other Server makes a one-Server Compute.
//
// Every time is on Clock, CLOCK_BOOTTIME on a Server, which counts a suspend; no wall clock is compared with anything.
// What must outlive a reboot (the epochs seen and held, and the fenced workloads) is kept in Directory/lease.json,
// synced; the times are kept in Directory/lease-times.json with the boot they count on, and are void in another boot.
type Lease struct {
	// Self is this Server's ID.
	Self string
	// Clock is CLOCK_BOOTTIME (BootClock).
	Clock func() time.Duration
	// Boot names the current boot (BootID): the times on disk count only within it.
	Boot      string
	Directory string
	// Owned is the applied workloads document's revision (nil before the first) and the workloads it owns.
	Owned func() (*string, []v1.OwnershipEpoch)
	// Net is the applied network document's Servers with the Apps role and its moved workloads, and false while no
	// network document is loaded. Without one the takeover set is unknown, not empty: nothing fenceable runs.
	Net func() ([]v1.LeaseMember, []v1.MovedWorkload, bool)
	// Generation is the applied workloads document's generation, which a heartbeat reports; nil reports 0.
	Generation func() int64
	// OnChange is told each time a workload is fenced or may run again, and when the Server first hears in a boot
	// (Heard), so the containers they cover stop or start at once (the reconciler's Kick). It must not block.
	OnChange func()

	mu    sync.Mutex
	kept  leaseKept
	times leaseTimes
	// wanted is the workloads revision the latest renewal named.
	wanted  *string
	renewed bool
	dirty   bool
	// roundTrip asks the Reporter for a heartbeat now: a Cron run fell due and waits for a fresh round trip.
	roundTrip chan struct{}
}

// leaseKept is Directory/lease.json.
type leaseKept struct {
	// Seen is the highest epoch the Agent has seen of each workload, from documents, renewals and "moved" answers.
	Seen map[string]int64 `json:"seen"`
	// Held is the highest epoch at which a document gave each workload to this Server.
	Held map[string]int64 `json:"held"`
	// Fenced are the workloads that may not run until a renewal lets them.
	Fenced map[string]string `json:"fenced"`
}

// leaseTimes is Directory/lease-times.json: times on the boot clock, meaningful within Boot only.
type leaseTimes struct {
	Boot string `json:"boot"`
	// Deadline is when the lease expires; zero before the first renewal.
	Deadline time.Duration `json:"deadline"`
	// Answered is when a takeover-set member last answered a probe; RoundTrip when the latest round trip that came
	// back (a heartbeat answered, a probe answered) started.
	Answered  time.Duration `json:"answered"`
	RoundTrip time.Duration `json:"roundTrip"`
	// Watching is when the Agent started keeping contacts, and Contacts each peer's last probe or answer.
	Watching time.Duration            `json:"watching"`
	Contacts map[string]time.Duration `json:"contacts"`
	// Heard is set once, in this boot, a member answered a probe or the Server applied the workloads revision a
	// renewal named: what it then runs is what Fastploy holds now (Heard).
	Heard bool `json:"heard"`
}

func (l *Lease) keptPath() string  { return filepath.Join(l.Directory, "lease.json") }
func (l *Lease) timesPath() string { return filepath.Join(l.Directory, "lease-times.json") }

// Load reads what an earlier Agent kept. Times of another boot are void: the lease counts as expired, no member as
// heard from, and the contacts start afresh. Within the boot the contacts are kept, but the watch starts again now:
// the times are written every P, so a contact in the last P before the restart may be missing, and the control plane
// must not take this Server's word for a time it may not have seen. While lease.json is damaged, what was fenced and
// which workloads moved away is unknown, so the times are void too: nothing a move could have taken runs before the
// Server heard again who holds it.
func (l *Lease) Load() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.kept = leaseKept{Seen: map[string]int64{}, Held: map[string]int64{}, Fenced: map[string]string{}}
	err := readJSON(l.keptPath(), &l.kept)
	damaged := errors.Is(err, statefile.ErrDamaged)
	if err != nil && !damaged {
		return err
	}
	if damaged {
		slog.Error("the lease's state is damaged: workloads another Server may hold wait until this one heard", "error", err)
		l.kept = leaseKept{}
	}
	for _, m := range []*map[string]int64{&l.kept.Seen, &l.kept.Held} {
		if *m == nil {
			*m = map[string]int64{}
		}
	}
	if l.kept.Fenced == nil {
		l.kept.Fenced = map[string]string{}
	}
	var times leaseTimes
	if err := readJSON(l.timesPath(), &times); err != nil {
		slog.Warn("the lease's times are void", "error", err)
	}
	if times.Boot == l.Boot && times.Contacts != nil && !damaged {
		l.times = times
		l.times.Watching = l.Clock()
		return nil
	}
	l.times = leaseTimes{Boot: l.Boot, Watching: l.Clock(), Contacts: map[string]time.Duration{}}
	return nil
}

func readJSON(path string, into any) error {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := v1.Decode(data, into); err != nil {
		return statefile.Damaged(path, err)
	}
	return nil
}

// members is the takeover set: every Server of the network document with the Apps role but this one, and false while
// no network document is loaded.
func (l *Lease) members() ([]v1.LeaseMember, bool) {
	if l.Net == nil {
		return nil, false
	}
	servers, _, loaded := l.Net()
	if !loaded {
		return nil, false
	}
	return slices.DeleteFunc(slices.Clone(servers), func(m v1.LeaseMember) bool { return m.Server == l.Self }), true
}

// alone says whether a loaded network document makes this a one-Server Compute: no takeover set, no fence.
func (l *Lease) alone() bool {
	members, known := l.members()
	return known && len(members) == 0
}

// Renewed takes a heartbeat's answer: the lease runs L from when that heartbeat was sent, and the renewal's epochs
// and revision are what a fenced workload waits for.
func (l *Lease) Renewed(sent time.Duration, answer v1.LeaseAnswer) {
	l.mu.Lock()
	defer l.mu.Unlock()
	// The rule is judged as it stood just before the answer: after a suspend nothing ran it in between.
	l.check()
	l.times.Deadline = max(l.times.Deadline, sent+LeaseDuration)
	l.times.RoundTrip = max(l.times.RoundTrip, sent)
	_, owned := l.owned()
	elsewhere := false
	for _, entry := range answer.Epochs {
		epoch, ok := owned[entry.Workload]
		elsewhere = elsewhere || ok && entry.Epoch > max(epoch, l.kept.Seen[entry.Workload])
		l.see(entry.Workload, entry.Epoch)
	}
	l.wanted, l.renewed = answer.Revision, true
	l.check()
	l.saveTimes()
	if elsewhere {
		// Another Server holds a workload this one runs: it stops at once, not at the reconciler's next pass.
		l.changed()
	}
}

// Answered takes a member's answer to the probe sent at started: the member is heard from, and each workload it says
// moved away from this Server is fenced at once, unless the applied document gave it back at a higher epoch. Only an answer within answerWithin of its probe, once the workloads
// document is loaded, vouches for the Server or is a round trip: an older one proves nothing about when the member
// last heard from it.
func (l *Lease) Answered(peer string, started time.Duration, moved []v1.OwnershipEpoch) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.check()
	now := l.Clock()
	l.times.Contacts[peer] = now
	// Before the workloads document is loaded, the fence rule cannot see what this Server owns, so an answer then
	// would vouch for workloads an expired lease never fenced.
	if revision, _ := l.owned(); revision != nil && now-started <= answerWithin {
		l.times.Answered = max(l.times.Answered, now)
		l.times.RoundTrip = max(l.times.RoundTrip, started)
	}
	_, owned := l.owned()
	for _, workload := range moved {
		if epoch, ok := owned[workload.Workload]; ok && epoch > workload.Epoch {
			continue
		}
		l.see(workload.Workload, workload.Epoch)
		l.fence(workload.Workload, fmt.Sprintf("Server %s answered that it moved at epoch %d", peer, workload.Epoch))
	}
	l.hear()
	l.dirty = true
	l.check()
}

// Contacted records a probe from a member.
func (l *Lease) Contacted(peer string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.times.Contacts[peer] = l.Clock()
	l.dirty = true
}

// Moved is what this Server answers peer's probe with: each workload the network document says moved away from it.
func (l *Lease) Moved(peer string) []v1.OwnershipEpoch {
	if l.Net == nil {
		return []v1.OwnershipEpoch{}
	}
	_, moved, _ := l.Net()
	answer := []v1.OwnershipEpoch{}
	for _, workload := range moved {
		if workload.From == peer {
			answer = append(answer, v1.OwnershipEpoch{Workload: workload.Workload, Epoch: workload.Epoch})
		}
	}
	return answer
}

// Allowed says whether a fenceable workload may run now: this Server owns it at an epoch no lower than any seen, it
// is not fenced, and the lease holds or a member vouched for the Server within the last P.
func (l *Lease) Allowed(workload string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.check()
	return l.allowed(workload)
}

// MayFire says whether a Cron run of workload that fell due at due may start: it is Allowed and, with a non-empty
// takeover set, a round trip that started at or after due came back without saying it moved. Without one yet, it asks
// for a heartbeat (RoundTripWanted): at once when no member answered within the last P, as with every member down the
// heartbeats' fixed 15-second phase alone could miss every due time by more than P; else once a probe round passed
// without one.
func (l *Lease) MayFire(workload string, due time.Duration) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.check()
	if !l.allowed(workload) {
		return false
	}
	if l.alone() || l.times.RoundTrip >= due {
		return true
	}
	if now := l.Clock(); now-l.times.Answered > ProbeEvery || now-due >= probeRoundEvery {
		select {
		case l.roundTripChannel() <- struct{}{}:
		default:
		}
	}
	return false
}

// RoundTripWanted is signalled when a Cron run waits for a round trip that started at or after its due time: the
// Reporter answers it with a heartbeat at once.
func (l *Lease) RoundTripWanted() <-chan struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.roundTripChannel()
}

func (l *Lease) roundTripChannel() chan struct{} {
	if l.roundTrip == nil {
		l.roundTrip = make(chan struct{}, 1)
	}
	return l.roundTrip
}

func (l *Lease) allowed(workload string) bool {
	if _, fenced := l.kept.Fenced[workload]; fenced {
		return false
	}
	if _, known := l.members(); !known {
		return false
	}
	_, owned := l.owned()
	epoch, ok := owned[workload]
	return ok && epoch >= l.kept.Seen[workload]
}

// owned is the applied workloads document's revision and its workloads at their epochs.
func (l *Lease) owned() (*string, map[string]int64) {
	if l.Owned == nil {
		return nil, map[string]int64{}
	}
	revision, ownership := l.Owned()
	owned := make(map[string]int64, len(ownership))
	for _, entry := range ownership {
		owned[entry.Workload] = entry.Epoch
	}
	return revision, owned
}

// Report is what the next heartbeat tells of the lease.
func (l *Lease) Report() v1.LeaseReport {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.Clock()
	report := v1.LeaseReport{WatchingMs: (now - l.times.Watching).Milliseconds(), Contacts: []v1.LeaseContact{},
		Epochs: []v1.LeaseEpoch{}}
	if l.Generation != nil {
		report.Generation = l.Generation()
	}
	members, _ := l.members()
	for _, member := range members {
		contact := v1.LeaseContact{Server: member.Server}
		if at, ok := l.times.Contacts[member.Server]; ok {
			age := (now - at).Milliseconds()
			contact.AgeMs = &age
		}
		report.Contacts = append(report.Contacts, contact)
	}
	for _, workload := range slices.Sorted(maps.Keys(l.kept.Seen)) {
		epoch := l.kept.Seen[workload]
		held, ok := l.kept.Held[workload]
		report.Epochs = append(report.Epochs, v1.LeaseEpoch{Workload: workload, Epoch: epoch, Held: ok && held == epoch})
	}
	return report
}

// Fenced is each fenced workload and why, and each owned one held while no network document is loaded.
func (l *Lease) Fenced() map[string]string {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.check()
	fenced := maps.Clone(l.kept.Fenced)
	if _, known := l.members(); !known {
		_, owned := l.owned()
		for workload := range owned {
			if _, ok := fenced[workload]; !ok && leased(workload) {
				fenced[workload] = "the network document is not loaded, so the Servers that could take it over are unknown"
			}
		}
	}
	return fenced
}

// Heard says whether the Server may start what binds a volume: it has no takeover set, or in this boot a member
// answered a probe (which names every workload moved away from it) or it applied the workloads revision a renewal
// named. After a reboot the document on disk may still hold a Replica whose volume was restored on another Server
// while this one was away; it starts nothing of the kind before it heard which.
func (l *Lease) Heard() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.check()
	return l.times.Heard || l.alone()
}

// Run evaluates the fence rule every second, so a fence the expired lease calls for is never missed between the
// events that change it, and keeps the times on disk, until ctx ends.
func (l *Lease) Run(ctx context.Context) {
	tick := time.NewTicker(leaseCheckEvery)
	defer tick.Stop()
	persist := time.NewTicker(ProbeEvery)
	defer persist.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			l.mu.Lock()
			l.check()
			l.mu.Unlock()
		case <-persist.C:
			l.mu.Lock()
			if l.dirty {
				l.saveTimes()
			}
			l.mu.Unlock()
		}
	}
}

// check applies the fence rule as of now: the documents' epochs, the expired lease's fence, and the unfencing a
// renewal allows.
func (l *Lease) check() {
	revision, owned := l.owned()
	if l.renewed && l.wanted != nil && revision != nil && *l.wanted == *revision {
		l.hear()
	}
	for workload, epoch := range owned {
		l.see(workload, epoch)
		if epoch >= l.kept.Held[workload] {
			l.hold(workload, epoch)
		}
	}
	if reason, expired := l.expired(); expired {
		for workload := range owned {
			if leased(workload) {
				l.fence(workload, reason)
			}
		}
		return
	}
	l.unfence(revision, owned)
}

// leased says whether the workload runs only under the Server's lease: every one but a volume.
func leased(workload string) bool { return !strings.HasPrefix(workload, VolumeWorkload("")) }

// expired says whether the lease expired with no member's answer within the last P, and why.
func (l *Lease) expired() (string, bool) {
	now := l.Clock()
	// An unknown takeover set holds every fenceable workload (allowed) without a fence that outlives it.
	if members, known := l.members(); !known || len(members) == 0 || now < l.times.Deadline {
		return "", false
	}
	if l.times.Answered > 0 && now-l.times.Answered <= ProbeEvery {
		return "", false
	}
	return fmt.Sprintf("the lease expired and no member of the takeover set answered within %s", ProbeEvery), true
}

// unfence starts again each fenced workload the latest renewal allows: its revision applied, the workload in it at an
// epoch no lower than any seen.
func (l *Lease) unfence(revision *string, owned map[string]int64) {
	// A renewal counts only while the lease it gave runs: the answer to a heartbeat sent before a long pause does not.
	if !l.renewed || l.Clock() >= l.times.Deadline || l.wanted == nil || revision == nil || *l.wanted != *revision {
		return
	}
	for workload := range l.kept.Fenced {
		if epoch, ok := owned[workload]; ok && epoch >= l.kept.Seen[workload] {
			delete(l.kept.Fenced, workload)
			slog.Info("a fenced workload may run again", "workload", workload, "epoch", epoch, "revision", *revision)
			l.saveKept()
			l.changed()
		}
	}
}

func (l *Lease) see(workload string, epoch int64) {
	if seen, ok := l.kept.Seen[workload]; !ok || epoch > seen {
		l.kept.Seen[workload] = epoch
		l.saveKept()
	}
}

func (l *Lease) hold(workload string, epoch int64) {
	if held, ok := l.kept.Held[workload]; !ok || epoch > held {
		l.kept.Held[workload] = epoch
		l.saveKept()
	}
}

func (l *Lease) fence(workload, reason string) {
	if _, fenced := l.kept.Fenced[workload]; fenced {
		return
	}
	l.kept.Fenced[workload] = reason
	// Only a renewal that comes after the fence lets the workload run again.
	l.wanted, l.renewed = nil, false
	slog.Warn("a workload is fenced", "workload", workload, "reason", reason)
	l.saveKept()
	l.changed()
}

// hear records that the Server heard in this boot (Heard).
func (l *Lease) hear() {
	if l.times.Heard {
		return
	}
	l.times.Heard, l.dirty = true, true
	l.changed()
}

func (l *Lease) changed() {
	if l.OnChange != nil {
		l.OnChange()
	}
}

// saveKept writes lease.json, synced: a fence or an epoch is never lost to a crash. A failure is logged; the state in
// memory still holds.
func (l *Lease) saveKept() {
	if err := l.write(l.keptPath(), l.kept); err != nil {
		slog.Error("the lease's state was not kept", "error", err)
	}
}

func (l *Lease) saveTimes() {
	if err := l.write(l.timesPath(), l.times); err != nil {
		slog.Warn("the lease's times were not kept", "error", err)
		return
	}
	l.dirty = false
}

func (l *Lease) write(path string, value any) error {
	data, err := v1.Encode(value)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(l.Directory, 0o700); err != nil {
		return err
	}
	return statefile.Write(path, data, 0o600)
}
