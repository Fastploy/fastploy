package runtime

import (
	"context"
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const job = "cron:cmjob0000000000000backup"

// leaseBed is a Lease on a fake CLOCK_BOOTTIME, with the documents it reads.
type leaseBed struct {
	t         *testing.T
	now       time.Duration
	directory string
	boot      string
	revision  *string
	ownership []v1.OwnershipEpoch
	servers   []v1.LeaseMember
	moved     []v1.MovedWorkload
	lease     *Lease
}

func newLeaseBed(t *testing.T, peers ...string) *leaseBed {
	t.Helper()
	bed := &leaseBed{t: t, now: time.Hour, directory: t.TempDir(), boot: "boot-1"}
	bed.servers = []v1.LeaseMember{{Server: "a", Address: "10.192.37.1"}}
	for i, peer := range peers {
		bed.servers = append(bed.servers, v1.LeaseMember{Server: peer, Address: "10.192.37." + string(rune('2'+i))})
	}
	bed.apply("r1", 1)
	bed.open()
	return bed
}

// open starts a Lease, as an Agent's start does, on what earlier ones kept.
func (b *leaseBed) open() {
	b.lease = &Lease{Self: "a", Clock: func() time.Duration { return b.now }, Boot: b.boot, Directory: b.directory,
		Owned: func() (*string, []v1.OwnershipEpoch) { return b.revision, b.ownership },
		Net: func() ([]v1.LeaseMember, []v1.MovedWorkload, bool) {
			return b.servers, b.moved, b.servers != nil
		}}
	if err := b.lease.Load(); err != nil {
		b.t.Fatal(err)
	}
}

// apply is the Agent applying a workloads revision that gives it the job at epoch.
func (b *leaseBed) apply(revision string, epoch int64) {
	b.revision = &revision
	b.ownership = []v1.OwnershipEpoch{{Workload: job, Epoch: epoch}}
}

// renew is a heartbeat sent now whose answer names revision and the job at epoch.
func (b *leaseBed) renew(revision string, epoch int64) {
	b.lease.Renewed(b.now, v1.LeaseAnswer{Revision: &revision, Epochs: []v1.OwnershipEpoch{{Workload: job, Epoch: epoch}}})
}

func (b *leaseBed) at(offset time.Duration) *leaseBed {
	b.now = time.Hour + offset
	return b
}

func (b *leaseBed) allowed(want bool, what string) {
	b.t.Helper()
	if got := b.lease.Allowed(job); got != want {
		b.t.Fatalf("%s (boot clock %s): Allowed = %v, want %v; fenced %v", what, b.now, got, want, b.lease.Fenced())
	}
}

func TestTheLeaseFencesAtItsDeadlineCountedFromTheHeartbeatSent(t *testing.T) {
	// The only member is down: the Agent still fences once its lease expired, correctness before availability.
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.allowed(true, "renewed")
	bed.at(LeaseDuration-time.Millisecond).allowed(true, "1 ms before L")
	bed.at(LeaseDuration).allowed(false, "at L")
	if reason := bed.lease.Fenced()[job]; reason == "" {
		t.Fatal("the fence has no reason")
	}
}

func TestAOneServerComputeNeverFences(t *testing.T) {
	bed := newLeaseBed(t)
	bed.allowed(true, "never renewed")
	bed.renew("r1", 1)
	bed.at(24*time.Hour).allowed(true, "a day without the control plane")
	if !bed.lease.MayFire(job, bed.now) {
		t.Fatal("a one-Server Compute's run waited for a round trip")
	}
}

func TestMembersAnsweringWithinPKeepAnExpiredLeaseRunning(t *testing.T) {
	bed := newLeaseBed(t, "b", "c")
	bed.renew("r1", 1)
	// Probes answered every round, P/2 and some latency, past the deadline: the control plane is away, the mesh
	// vouches. The rule is judged before each answer is taken, so answers a full P apart would not do.
	step := probeRoundEvery + 80*time.Millisecond
	for offset := step; offset <= 10*time.Minute; offset += step {
		bed.at(offset)
		bed.lease.Answered("c", bed.now, nil)
		bed.allowed(true, "the mesh up")
	}
	last := bed.now
	bed.now = last + ProbeEvery
	bed.allowed(true, "exactly P after the last answer")
	bed.now = last + ProbeEvery + time.Millisecond
	bed.allowed(false, "1 ms past P after the last answer")
	// The fence holds when the members answer again: only a renewal lets the job run.
	bed.lease.Answered("b", bed.now, nil)
	bed.allowed(false, "answers again")
}

func TestAnAnswerMoreThanPAfterThePreviousOneComesTooLate(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.at(LeaseDuration)
	bed.lease.Answered("b", bed.now, nil)
	bed.at(LeaseDuration + ProbeEvery + 5*time.Millisecond)
	bed.lease.Answered("b", bed.now, nil)
	bed.allowed(false, "an answer P + 5 ms after the previous one")
}

func TestAFencedWorkloadRunsAgainOnlyOnceTheRenewalsRevisionIsApplied(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.at(LeaseDuration).allowed(false, "expired")
	bed.at(LeaseDuration + time.Minute)
	bed.renew("r2", 1)
	bed.allowed(false, "renewed, r2 not applied yet")
	bed.apply("r2", 1)
	bed.allowed(true, "r2 applied")
}

func TestAMovedAnswerFencesAtOnceAndANewerEpochUnfences(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.at(5 * time.Second)
	bed.lease.Answered("b", bed.now, []v1.OwnershipEpoch{{Workload: job, Epoch: 2}})
	bed.allowed(false, "moved, within the lease")
	// The old revision again does not unfence it: epoch 1 is below the 2 seen.
	bed.renew("r1", 2)
	bed.allowed(false, "renewed at r1")
	// The job came back at epoch 3.
	bed.renew("r3", 3)
	bed.apply("r3", 3)
	bed.allowed(true, "moved back at epoch 3")
}

func TestAWorkloadNeverRunsBelowAnEpochSeen(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 4)
	bed.allowed(false, "the document at epoch 1, the renewal at 4")
	epochs := bed.lease.Report().Epochs
	if len(epochs) != 1 || epochs[0].Epoch != 4 || epochs[0].Held {
		t.Fatalf("epochs %+v", epochs)
	}
}

func TestASuspendThatOutlastsTheLeaseFencesOnResume(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.lease.Answered("b", bed.now, nil)
	// CLOCK_BOOTTIME counts the suspend: the clock jumps 5 minutes, and the first thing after it is b's answer.
	bed.at(5 * time.Minute)
	bed.lease.Answered("b", bed.now, nil)
	bed.allowed(false, "after a 5-minute suspend")
}

func TestAHypervisorStopIsInvisibleUntilAMovedAnswer(t *testing.T) {
	// No clock moves while the hypervisor holds the guest: the job still looks allowed, the documented exception, until
	// the first answer says it moved.
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.at(time.Second).allowed(true, "resumed, nothing heard yet")
	bed.lease.Answered("b", bed.now, []v1.OwnershipEpoch{{Workload: job, Epoch: 2}})
	bed.allowed(false, "the first answer says moved")
}

func TestTheAnswerToAHeartbeatSentBeforeAPauseDoesNotUnfence(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	sent := bed.now
	// The guest is frozen past its lease; the answer to the heartbeat it sent before comes after it resumes.
	bed.at(LeaseDuration + time.Minute)
	bed.lease.Renewed(sent, v1.LeaseAnswer{Revision: new("r1"), Epochs: []v1.OwnershipEpoch{{Workload: job, Epoch: 1}}})
	bed.allowed(false, "a stale renewal")
	bed.renew("r1", 1)
	bed.allowed(true, "a fresh renewal")
}

func TestACronRunNeedsARoundTripStartedAfterItWasDue(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	due := bed.now + time.Second
	bed.at(2 * time.Second)
	if bed.lease.MayFire(job, due) {
		t.Fatal("fired on a heartbeat sent before the run was due")
	}
	bed.lease.Answered("b", due-time.Millisecond, nil)
	if bed.lease.MayFire(job, due) {
		t.Fatal("fired on a probe sent before the run was due")
	}
	bed.lease.Answered("b", due, nil)
	if !bed.lease.MayFire(job, due) {
		t.Fatal("a probe sent when the run was due did not let it fire")
	}
}

func TestTheFenceOutlivesARestartAndTheTimesOnlyTheirBoot(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.at(LeaseDuration).allowed(false, "expired")
	bed.open()
	bed.allowed(false, "after an Agent restart")

	// Within the boot, a restarted Agent keeps the lease it held.
	other := newLeaseBed(t, "b")
	other.renew("r1", 1)
	other.open()
	other.at(time.Second).allowed(true, "restarted within the lease")
	// In another boot the times are void: the lease counts as expired and nobody as heard from.
	other.boot = "boot-2"
	other.open()
	other.allowed(false, "after a reboot without the control plane")
}

func TestTheReportCarriesContactAgesAndEpochs(t *testing.T) {
	bed := newLeaseBed(t, "b", "c")
	bed.renew("r1", 1)
	bed.lease.Contacted("b")
	bed.at(1500 * time.Millisecond)
	report := bed.lease.Report()
	if report.WatchingMs != 1500 || len(report.Contacts) != 2 {
		t.Fatalf("report %+v", report)
	}
	if b, c := report.Contacts[0], report.Contacts[1]; b.Server != "b" || b.AgeMs == nil || *b.AgeMs != 1500 ||
		c.Server != "c" || c.AgeMs != nil {
		t.Fatalf("contacts %+v %+v", b, c)
	}
	if epochs := report.Epochs; len(epochs) != 1 || epochs[0] != (v1.LeaseEpoch{Workload: job, Epoch: 1, Held: true}) {
		t.Fatalf("epochs %+v", epochs)
	}
	bed.moved = []v1.MovedWorkload{{Workload: job, From: "b", Epoch: 2}, {Workload: "cron:x", From: "c", Epoch: 1}}
	if moved := bed.lease.Moved("b"); len(moved) != 1 || moved[0].Epoch != 2 {
		t.Fatalf("moved for b %+v", moved)
	}
}

func TestAHeartbeatCarriesTheLeaseAndItsAnswerRenewsIt(t *testing.T) {
	bed := newLeaseBed(t, "b")
	journal := openJournal(t, t.TempDir(), nil)
	recorder := &Recorder{Journal: journal, Observe: func() v1.RuntimeContainers { return v1.RuntimeContainers{} }}
	var sent *v1.LeaseReport
	revision := "r1"
	reporter := &Reporter{Journal: journal, Recorder: recorder, Lease: bed.lease,
		Post: func(_ context.Context, body []byte) ([]byte, error) {
			var report v1.RuntimeReport
			if err := v1.Decode(body, &report); err != nil {
				return nil, err
			}
			answer := v1.RuntimeRecorded{Sequence: report.Sequence}
			if report.Kind == v1.RuntimeReportHeartbeat {
				sent = report.Lease
				answer.Lease = &v1.LeaseAnswer{Revision: &revision, Epochs: []v1.OwnershipEpoch{{Workload: job, Epoch: 1}}}
				// The answer comes back a while after the heartbeat left.
				bed.now += 5 * time.Second
			}
			return v1.Encode(answer)
		}}
	if err := reporter.Round(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if sent == nil || len(sent.Contacts) != 1 {
		t.Fatalf("the heartbeat's lease: %+v", sent)
	}
	// The deadline counts from the send, 5 seconds before the answer.
	bed.now = time.Hour + LeaseDuration - time.Millisecond
	bed.allowed(true, "1 ms before L from the send")
	bed.now = time.Hour + LeaseDuration
	bed.allowed(false, "L from the send")
}

func TestTheReportCarriesTheAppliedGeneration(t *testing.T) {
	bed := newLeaseBed(t)
	if report := bed.lease.Report(); report.Generation != 0 {
		t.Fatalf("without a Generation the report says %d", report.Generation)
	}
	bed.lease.Generation = func() int64 { return 41 }
	if report := bed.lease.Report(); report.Generation != 41 {
		t.Fatalf("generation %d, want 41", report.Generation)
	}
}

// The control plane is restored to before the job moved from this Server to b at epoch 2. Its
// renewal and the document it then sends still give the job to this Server at epoch 1; the old copy stays fenced.
func TestARestoredControlPlaneNeverUnfencesACopyThatMovedAway(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.lease.Answered("b", bed.now, []v1.OwnershipEpoch{{Workload: job, Epoch: 2}})
	bed.allowed(false, "b answered that the job moved at epoch 2")

	bed.apply("r0", 1)
	bed.renew("r0", 1)
	bed.allowed(false, "a restored control plane's renewal and document at epoch 1")
	bed.open()
	bed.allowed(false, "after a restart of the Agent")
	if epochs := bed.lease.Report().Epochs; len(epochs) != 1 || epochs[0] != (v1.LeaseEpoch{Workload: job, Epoch: 2}) {
		t.Fatalf("the heartbeat reports %+v, not the epoch the job moved at", epochs)
	}
}

// The control plane moves a lost Server's Cron jobs once every member reports its last contact before T0 + L - P - P/2,
// and lets the new owner fire only the due times after T0 and those contacts. Both rest on what these tests pin: past
// its deadline D (never after T0 + L) the Agent runs a workload only while a member answered, within P/2, a probe it
// sent at or after now - P - P/2; and it fires a due time only on a round trip that started at or after it, a heartbeat
// answered (at or before T0) or a probe a member received.

func TestAnAnswerVouchesOnlyWithinHalfPOfItsProbe(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.at(LeaseDuration - time.Second)
	// The probe left P/2 + 1 ms before its answer came: it says nothing about when b last heard from this Server.
	bed.lease.Answered("b", bed.now-answerWithin-time.Millisecond, nil)
	bed.at(LeaseDuration).allowed(false, "at L, with only a late answer")
	if bed.lease.MayFire(job, bed.now-answerWithin) {
		t.Fatal("a late answer counted as a round trip")
	}

	other := newLeaseBed(t, "b")
	other.renew("r1", 1)
	other.at(LeaseDuration - time.Second)
	other.lease.Answered("b", other.now-answerWithin, nil)
	other.at(LeaseDuration-time.Second+ProbeEvery).allowed(true, "P after an answer P/2 after its probe")
	other.at(LeaseDuration-time.Second+ProbeEvery+time.Millisecond).allowed(false, "P and 1 ms after it")

	// A late answer that says the workload moved still fences it.
	moved := newLeaseBed(t, "b")
	moved.renew("r1", 1)
	moved.lease.Answered("b", moved.now-time.Minute, []v1.OwnershipEpoch{{Workload: job, Epoch: 2}})
	moved.allowed(false, "a late answer saying it moved")
}

func TestASuspendBetweenAProbeAndItsAnswerVouchesForNothing(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	sent := bed.now + LeaseDuration - 2*time.Second
	// The probe left 2 s before the deadline; the Server was suspended for a minute, and the answer came after.
	bed.at(LeaseDuration + time.Minute)
	bed.lease.Answered("b", sent, nil)
	bed.allowed(false, "an answer to a probe sent before a suspend")
	if bed.lease.MayFire(job, sent) {
		t.Fatal("an answer to a probe sent before a suspend was a round trip")
	}
}

func TestARestartedAgentWatchesAgainFromItsStart(t *testing.T) {
	// The times are written every P: a contact just before a restart may be lost, so the watch starts again.
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.lease.Contacted("b")
	bed.renew("r1", 1)
	bed.at(time.Minute)
	if report := bed.lease.Report(); report.WatchingMs != time.Minute.Milliseconds() {
		t.Fatalf("watching for %d ms before the restart", report.WatchingMs)
	}
	bed.open()
	bed.at(time.Minute + 2*time.Second)
	report := bed.lease.Report()
	if report.WatchingMs != 2_000 {
		t.Fatalf("watching for %d ms, want 2000 since the restart", report.WatchingMs)
	}
	if age := report.Contacts[0].AgeMs; age == nil || *age != (time.Minute+2*time.Second).Milliseconds() {
		t.Fatalf("the contact kept across the restart: %v", age)
	}
}

func TestACronRunWaitingForARoundTripAsksForAHeartbeat(t *testing.T) {
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	wanted := bed.lease.RoundTripWanted()
	due := bed.now + time.Second
	bed.at(time.Second)
	for range 3 {
		if bed.lease.MayFire(job, due) {
			t.Fatal("fired without a round trip")
		}
	}
	select {
	case <-wanted:
	default:
		t.Fatal("no heartbeat was asked for")
	}
	select {
	case <-wanted:
		t.Fatal("the asks were not coalesced into one heartbeat")
	default:
	}
	// The heartbeat it asked for leaves now: its answer lets the run fire, and nothing more is asked.
	bed.renew("r1", 1)
	if !bed.lease.MayFire(job, due) {
		t.Fatal("the heartbeat asked for did not let the run fire")
	}
	select {
	case <-wanted:
		t.Fatal("asked again after the round trip")
	default:
	}
	// With a member answering, the next probe round is the round trip: a heartbeat only once a round passed without.
	bed.at(time.Minute)
	bed.lease.Answered("b", bed.now, nil)
	due = bed.now + time.Millisecond
	bed.now = due + probeRoundEvery - time.Millisecond
	if bed.lease.MayFire(job, due) {
		t.Fatal("fired without a round trip")
	}
	select {
	case <-wanted:
		t.Fatal("asked for a heartbeat with a member answering")
	default:
	}
	bed.now = due + probeRoundEvery
	bed.lease.MayFire(job, due)
	select {
	case <-wanted:
	default:
		t.Fatal("no heartbeat was asked for after a probe round without a round trip")
	}
	// A fenced job asks for nothing.
	bed.at(LeaseDuration + time.Hour)
	if bed.lease.MayFire(job, bed.now) {
		t.Fatal("a fenced job fired")
	}
	select {
	case <-wanted:
		t.Fatal("a fenced job asked for a heartbeat")
	default:
	}
}

func TestAServerThatDiesAroundItsDeadline(t *testing.T) {
	// T0 is the control plane's record of the last renewal, at or after the heartbeat left (sent); D = sent + L is never
	// after T0 + L. Its peers answer each probe 20 ms after it leaves, every P/2, until the Server dies at died.
	const latency = 20 * time.Millisecond
	cases := []struct {
		name string
		died time.Duration
	}{
		{"8 s after T0, as DR-29 case 4 left it", 8 * time.Second},
		{"just before D - P - P/2", LeaseDuration - ProbeEvery - answerWithin - time.Millisecond},
		{"just before its deadline", LeaseDuration - time.Millisecond},
		{"just after its deadline", LeaseDuration + time.Millisecond},
		{"a minute after its deadline, its peers still answering", LeaseDuration + time.Minute},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			bed := newLeaseBed(t, "b")
			sent := bed.now
			bed.renew("r1", 1)
			deadline := sent + LeaseDuration
			lastProbe := time.Duration(-1)
			for probe := sent + probeRoundEvery; probe < sent+tc.died; probe += probeRoundEvery {
				bed.now = probe + latency
				bed.lease.Answered("b", probe, nil)
				lastProbe = probe
			}
			// The control plane sees the peer's last contact, at or after the last probe left.
			vouched := lastProbe >= deadline-ProbeEvery-answerWithin
			for at := sent + tc.died; at <= sent+tc.died+2*time.Minute; at += 100 * time.Millisecond {
				bed.now = at
				if allowed := bed.lease.Allowed(job); allowed && at >= deadline && !vouched {
					t.Fatalf("ran at D + %s though its peer's last contact was %s before D", at-deadline,
						deadline-lastProbe)
				}
				// It fires no due time after its last round trip: the renewal at T0, or its peer's last contact.
				if bed.lease.MayFire(job, max(sent, lastProbe)+time.Millisecond) {
					t.Fatalf("fired a due time after its last round trip at D + %s", at-deadline)
				}
			}
			bed.now = max(deadline, lastProbe+latency+ProbeEvery) + time.Millisecond
			bed.allowed(false, "P after its last answer, past its deadline")
		})
	}
}

// TestTheLeaseRunsOnlyOnEvidenceItsPeersReport checks, over random histories of renewals, probe answers (fresh, late
// and lost), suspends, restarts and reboots, the two facts the control plane's rule rests on.
func TestTheLeaseRunsOnlyOnEvidenceItsPeersReport(t *testing.T) {
	vouchedPast, fired := 0, 0
	for seed := range uint64(30) {
		rng := rand.New(rand.NewPCG(seed, 2026_12_08))
		bed := newLeaseBed(t, "b", "c")
		// renewed is when the latest answered heartbeat left (T0 is no earlier); probed when the latest probe a member
		// answered left (its contact is no earlier).
		renewed, probed := time.Duration(-1), time.Duration(-1)
		controlPlaneUntil := time.Hour + time.Duration(rng.IntN(120))*time.Second
		meshUntil := controlPlaneUntil + time.Duration(rng.IntN(300)-60)*time.Second
		for step := range 300 {
			switch roll := rng.IntN(1000); {
			case roll < 4:
				bed.now += time.Duration(rng.IntN(300)) * time.Second
			case roll < 8:
				bed.open()
			case roll < 10:
				bed.boot = fmt.Sprintf("boot-%d", step)
				bed.open()
			default:
				bed.now += time.Duration(rng.IntN(2000)) * time.Millisecond
			}
			if bed.now < controlPlaneUntil && rng.IntN(15) == 0 {
				sent := bed.now - time.Duration(rng.IntN(3000))*time.Millisecond
				bed.lease.Renewed(sent, v1.LeaseAnswer{Revision: new("r1"),
					Epochs: []v1.OwnershipEpoch{{Workload: job, Epoch: 1}}})
				renewed = max(renewed, sent)
			}
			if bed.now < meshUntil && rng.IntN(2) == 0 {
				// Most answers come within P/2 of their probe; a quarter much later, as a delayed datagram would.
				delay := 7 * time.Second
				if rng.IntN(4) == 0 {
					delay = time.Minute
				}
				started := bed.now - time.Duration(rng.Int64N(int64(delay)))
				bed.lease.Answered([]string{"b", "c"}[rng.IntN(2)], started, nil)
				probed = max(probed, started)
			}
			pastDeadline := renewed < 0 || bed.now >= renewed+LeaseDuration
			if bed.lease.Allowed(job) && pastDeadline {
				vouchedPast++
				if probed < bed.now-ProbeEvery-answerWithin {
					t.Fatalf("seed %d step %d: ran past its deadline with its last contact %s ago", seed, step,
						bed.now-probed)
				}
			}
			due := bed.now - time.Duration(rng.IntN(int(ProbeEvery/time.Millisecond)))*time.Millisecond
			if bed.lease.MayFire(job, due) {
				fired++
				if due > max(renewed, probed) {
					t.Fatalf("seed %d step %d: fired a due time %s after its last round trip", seed, step,
						due-max(renewed, probed))
				}
			}
		}
	}
	// The histories reach both cases the facts are about.
	t.Logf("ran past a deadline %d times, fired %d times", vouchedPast, fired)
	if vouchedPast == 0 || fired == 0 {
		t.Fatalf("ran past a deadline %d times, fired %d times", vouchedPast, fired)
	}
}

func TestNothingFenceableRunsWithoutTheNetworkDocument(t *testing.T) {
	// Before the network document is loaded, or when it cannot be read, the takeover set is unknown, not empty.
	bed := newLeaseBed(t, "b")
	bed.servers = nil
	bed.renew("r1", 1)
	wanted := bed.lease.RoundTripWanted()
	bed.allowed(false, "renewed, no network document")
	if bed.lease.MayFire(job, bed.now-time.Second) {
		t.Fatal("fired with no network document")
	}
	if reason := bed.lease.Fenced()[job]; !strings.Contains(reason, "network document") {
		t.Fatalf("the reason: %q", reason)
	}
	select {
	case <-wanted:
		t.Fatal("asked for a heartbeat for a job it may not run")
	default:
	}
	// A loaded document that lists only this Server is a one-Server Compute: it runs, and never fences.
	bed.servers = []v1.LeaseMember{{Server: "a", Address: "10.192.37.1"}}
	bed.allowed(true, "a one-Server Compute's document")
	bed.at(24*time.Hour).allowed(true, "a day without the control plane, alone")
	// With its peer listed again, and nothing heard, the expired lease fences.
	bed.servers = append(bed.servers, v1.LeaseMember{Server: "b", Address: "10.192.37.2"})
	bed.allowed(false, "a peer, an expired lease, nothing heard")
}

func TestAnswersBeforeTheWorkloadsDocumentLoadsVouchForNothing(t *testing.T) {
	// A new boot: the times are void, so the lease has expired. Probe answers come in before the workloads document
	// is loaded; once it is, the job it gives this Server is fenced, not vouched for.
	bed := newLeaseBed(t, "b")
	bed.renew("r1", 1)
	bed.boot = "boot-2"
	revision, ownership := bed.revision, bed.ownership
	bed.revision, bed.ownership = nil, nil
	bed.open()
	bed.at(time.Second)
	bed.lease.Answered("b", bed.now, nil)
	bed.revision, bed.ownership = revision, ownership
	bed.allowed(false, "the document loaded after the answer")
	if bed.lease.MayFire(job, bed.now-time.Second) {
		t.Fatal("fired on an answer taken before the workloads document loaded")
	}
}

func TestAServerHearsInABootFromAProbeAnswerOrTheRevisionARenewalNamed(t *testing.T) {
	changes := 0
	bed := newLeaseBed(t, "b")
	bed.lease.OnChange = func() { changes++ }
	if bed.lease.Heard() {
		t.Fatal("heard before any answer")
	}
	// A renewal naming a revision the Server has not applied yet is not enough: the document on disk may be older.
	bed.renew("r2", 1)
	if bed.lease.Heard() {
		t.Fatal("heard before it applied the revision the renewal named")
	}
	bed.apply("r2", 1)
	if !bed.lease.Heard() || changes == 0 {
		t.Fatalf("not heard once it applied r2 (%d changes)", changes)
	}
	// It stays heard across an Agent restart in the same boot, and not after a reboot.
	bed.lease.saveTimes()
	bed.open()
	if !bed.lease.Heard() {
		t.Fatal("an Agent restart forgot it heard")
	}
	bed.boot = "boot-2"
	bed.open()
	if bed.lease.Heard() {
		t.Fatal("a reboot kept what the previous boot heard")
	}
	// A member's answer names every workload moved away, so it is heard at once.
	bed.lease.Answered("b", bed.now, nil)
	if !bed.lease.Heard() {
		t.Fatal("a member's answer was not heard")
	}
}

func TestAOneServerComputeHasHeardAlways(t *testing.T) {
	bed := newLeaseBed(t)
	if !bed.lease.Heard() {
		t.Fatal("a Server without a takeover set waited to hear")
	}
}

func TestARenewalThatGivesAWorkloadToAnotherServerIsToldOfAtOnce(t *testing.T) {
	changes := 0
	bed := newLeaseBed(t, "b")
	bed.lease.OnChange = func() { changes++ }
	bed.renew("r1", 1)
	before := changes
	bed.renew("r2", 2)
	bed.allowed(false, "held elsewhere at a higher epoch")
	if changes != before+1 {
		t.Fatalf("%d changes for a workload held elsewhere: what runs it here waits for the next pass", changes-before)
	}
	bed.renew("r2", 2)
	if changes != before+1 {
		t.Fatal("an epoch already seen was told again")
	}
}

func TestAVolumeAMemberSaysMovedIsFencedAndToldOfOnce(t *testing.T) {
	changes := 0
	bed := newLeaseBed(t, "b")
	bed.lease.OnChange = func() { changes++ }
	bed.renew("r1", 1)
	before := changes
	volume := VolumeWorkload("2c7d3b8e-7a5f-4c8e-9d1a-0b1c2d3e4f50")
	bed.lease.Answered("b", bed.now, []v1.OwnershipEpoch{{Workload: volume, Epoch: 1}})
	if reason := bed.lease.Fenced()[volume]; reason == "" {
		t.Fatalf("the moved volume is not fenced: %v", bed.lease.Fenced())
	}
	if changes != before+1 {
		t.Fatalf("%d changes for one fence", changes-before)
	}
	bed.lease.Answered("b", bed.now, []v1.OwnershipEpoch{{Workload: volume, Epoch: 1}})
	if changes != before+1 {
		t.Fatal("a fence already known was told again")
	}
	// No document gives the Server that copy again: no renewal lets it run.
	bed.renew("r1", 1)
	if bed.lease.Allowed(volume) {
		t.Fatal("a volume restored elsewhere may run here again")
	}
}

func TestAVolumeGivenBackRunsAgainOnceItsDocumentIsApplied(t *testing.T) {
	bed := newLeaseBed(t, "b")
	volume := VolumeWorkload("2c7d3b8e-7a5f-4c8e-9d1a-0b1c2d3e4f50")
	fenced := func() bool { _, ok := bed.lease.Fenced()[volume]; return ok }
	moved := []v1.OwnershipEpoch{{Workload: volume, Epoch: 1}}
	bed.lease.Answered("b", bed.now, moved)
	// The fence outlives the members' answers: without the document, the Server cannot tell a restore that ended from
	// a member that knows nothing of it.
	bed.lease.Answered("b", bed.now, nil)
	bed.renew("r1", 1)
	if !fenced() {
		t.Fatal("the fence was lifted before a document gave the volume back")
	}

	bed.apply("r2", 1)
	bed.ownership = append(bed.ownership, v1.OwnershipEpoch{Workload: volume, Epoch: 2})
	bed.renew("r2", 1)
	if fenced() {
		t.Fatalf("the volume given back is still fenced: %v", bed.lease.Fenced())
	}
	// A member that has not applied the newest network document still says it moved at the epoch before.
	bed.lease.Answered("b", bed.now, moved)
	if fenced() {
		t.Fatal("an answer older than the document fenced the volume")
	}
	// A later restore elsewhere takes it away again.
	bed.lease.Answered("b", bed.now, []v1.OwnershipEpoch{{Workload: volume, Epoch: 3}})
	bed.renew("r2", 1)
	if !fenced() {
		t.Fatal("the volume of a later restore elsewhere is not fenced")
	}
}

func TestAnExpiredLeaseFencesNoVolume(t *testing.T) {
	bed := newLeaseBed(t, "b")
	volume := VolumeWorkload("2c7d3b8e-7a5f-4c8e-9d1a-0b1c2d3e4f50")
	bed.ownership = append(bed.ownership, v1.OwnershipEpoch{Workload: volume, Epoch: 2})
	bed.renew("r1", 1)
	bed.at(LeaseDuration).allowed(false, "expired")
	if reason, ok := bed.lease.Fenced()[volume]; ok {
		t.Fatalf("the volume is fenced: %s", reason)
	}
	bed.servers = nil
	if reason, ok := bed.lease.Fenced()[volume]; ok {
		t.Fatalf("the volume is fenced without a network document: %s", reason)
	}
}
