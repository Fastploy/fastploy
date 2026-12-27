package runtime

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func status(id, phase string, restarts int) *v1.ContainerStatus {
	return &v1.ContainerStatus{ID: id, App: "app", Environment: "env", Phase: phase, Restarts: restarts, Ports: []int{}}
}

func openJournal(t *testing.T, directory string, now func() time.Time) *Journal {
	t.Helper()
	journal, err := OpenJournal(directory, now)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = journal.Close() })
	return journal
}

func record(t *testing.T, journal *Journal, replica string, container *v1.ContainerStatus) bool {
	t.Helper()
	recorded, err := journal.Record(replica, container)
	if err != nil {
		t.Fatal(err)
	}
	return recorded
}

func TestJournalNumbersChangesAndSkipsWhatDidNotChange(t *testing.T) {
	journal := openJournal(t, t.TempDir(), nil)
	if !record(t, journal, "r-a", status("r-a", v1.PhasePulling, 0)) {
		t.Fatal("the first state was not recorded")
	}
	if record(t, journal, "r-a", status("r-a", v1.PhasePulling, 0)) {
		t.Fatal("an unchanged state was recorded")
	}
	record(t, journal, "r-a", status("r-a", v1.PhaseRunning, 0))
	if record(t, journal, "r-b", nil) {
		t.Fatal("the removal of an unknown Replica was recorded")
	}
	record(t, journal, "r-a", nil)
	batch := journal.Next(10)
	if len(batch.Events) != 3 || batch.Events[0].Sequence != 1 || batch.Events[2].Sequence != 3 ||
		batch.Events[2].Container != nil || len(batch.Epoch) != 32 {
		t.Fatalf("batch %+v", batch)
	}
	if batch.Digest != Digest(map[string]v1.ContainerStatus{}) {
		t.Fatal("the digest after the removal is not the empty state's")
	}
}

func TestJournalResumesItsEpochAndSequenceAfterARestart(t *testing.T) {
	directory := t.TempDir()
	journal := openJournal(t, directory, nil)
	record(t, journal, "r-a", status("r-a", v1.PhasePulling, 0))
	record(t, journal, "r-a", status("r-a", v1.PhaseRunning, 0))
	epoch, _, _ := journal.Position()
	// Killed after sending the batch, before its answer: nothing was acknowledged.
	sent := journal.Next(10)
	_ = journal.Close()

	reopened := openJournal(t, directory, nil)
	again := reopened.Next(10)
	if again.Epoch != epoch || len(again.Events) != 2 || again.Events[1].Sequence != sent.Events[1].Sequence ||
		again.Digest != sent.Digest {
		t.Fatalf("after a restart the journal sends %+v, not the same batch %+v", again, sent)
	}
	if err := reopened.Acknowledge(2); err != nil {
		t.Fatal(err)
	}
	record(t, reopened, "r-a", status("r-a", v1.PhaseBackoff, 1))
	_ = reopened.Close()

	third := openJournal(t, directory, nil)
	batch := third.Next(10)
	if batch.Epoch != epoch || len(batch.Events) != 1 || batch.Events[0].Sequence != 3 {
		t.Fatalf("after an acknowledgement and a restart: %+v", batch)
	}
	_, sequence, digest := third.Position()
	if sequence != 3 || digest != Digest(map[string]v1.ContainerStatus{"r-a": *status("r-a", v1.PhaseBackoff, 1)}) {
		t.Fatalf("position %d %s", sequence, digest)
	}
}

func TestJournalIgnoresALineACrashCutShort(t *testing.T) {
	directory := t.TempDir()
	journal := openJournal(t, directory, nil)
	record(t, journal, "r-a", status("r-a", v1.PhasePulling, 0))
	_ = journal.Close()
	file, _ := os.OpenFile(filepath.Join(directory, "events.jsonl"), os.O_APPEND|os.O_WRONLY, 0o600)
	_, _ = file.WriteString(`{"sequence":2,"at":"2026-12`)
	_ = file.Close()
	reopened := openJournal(t, directory, nil)
	record(t, reopened, "r-a", status("r-a", v1.PhaseRunning, 0))
	batch := reopened.Next(10)
	if len(batch.Events) != 2 || batch.Events[1].Sequence != 2 {
		t.Fatalf("batch %+v", batch.Events)
	}
}

func TestJournalStartsANewEpochWhenItCannotBeRead(t *testing.T) {
	directory := t.TempDir()
	journal := openJournal(t, directory, nil)
	record(t, journal, "r-a", status("r-a", v1.PhasePulling, 0))
	epoch, _, _ := journal.Position()
	_ = journal.Close()
	_ = os.WriteFile(filepath.Join(directory, "journal.json"), []byte("{"), 0o600)
	reopened := openJournal(t, directory, nil)
	newEpoch, sequence, _ := reopened.Position()
	if newEpoch == epoch || sequence != 0 || len(reopened.Next(10).Events) != 0 {
		t.Fatalf("epoch %s sequence %d", newEpoch, sequence)
	}
}

func TestJournalCapsItsEventsAndAsksForASnapshot(t *testing.T) {
	journal := openJournal(t, t.TempDir(), nil)
	journal.MaxEvents = 3
	for restarts := range 5 {
		record(t, journal, "r-a", status("r-a", v1.PhaseRunning, restarts))
	}
	if !journal.Next(10).Lost {
		t.Fatal("events beyond the cap were dropped without asking for a snapshot")
	}
	snapshot := journal.Snapshot()
	if snapshot.Sequence != 5 || len(snapshot.Containers) != 1 || snapshot.Containers[0].Restarts != 4 {
		t.Fatalf("snapshot %+v", snapshot)
	}
	if err := journal.AcknowledgeSnapshot(snapshot); err != nil {
		t.Fatal(err)
	}
	record(t, journal, "r-a", status("r-a", v1.PhaseRunning, 5))
	batch := journal.Next(10)
	if batch.Lost || len(batch.Events) != 1 || batch.Events[0].Sequence != 6 {
		t.Fatalf("after the snapshot: %+v", batch)
	}
}

func TestJournalDropsEventsOlderThanItsAge(t *testing.T) {
	now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	directory := t.TempDir()
	journal := openJournal(t, directory, clock)
	record(t, journal, "r-a", status("r-a", v1.PhasePulling, 0))
	_ = journal.Close()
	now = now.Add(JournalMaxAge + time.Minute)
	reopened := openJournal(t, directory, clock)
	if !reopened.Next(10).Lost {
		t.Fatal("an event older than a day was kept")
	}
}

func TestRecorderCoalescesAContainersChangesWithinTheWindow(t *testing.T) {
	journal := openJournal(t, t.TempDir(), nil)
	var mu sync.Mutex
	current := status("r-a", v1.PhasePulling, 0)
	observe := func() v1.RuntimeContainers {
		mu.Lock()
		defer mu.Unlock()
		return v1.RuntimeContainers{Healthy: true, Containers: []v1.ContainerStatus{*current}}
	}
	recorder := &Recorder{Journal: journal, Observe: observe, Window: 50 * time.Millisecond}
	for _, phase := range []string{v1.PhasePulling, v1.PhaseStarting, v1.PhaseRunning} {
		mu.Lock()
		current = status("r-a", phase, 0)
		mu.Unlock()
		recorder.Changed("r-a")
	}
	select {
	case <-journal.Wakeups():
	case <-time.After(5 * time.Second):
		t.Fatal("no event was recorded")
	}
	select {
	case <-journal.Wakeups():
		t.Fatal("the changes within one window made a second event")
	case <-time.After(150 * time.Millisecond):
	}
	events := journal.Next(10).Events
	if len(events) != 1 || events[0].Container.Phase != v1.PhaseRunning {
		t.Fatalf("three changes within the window made %+v", events)
	}
}

func TestRecorderObservesOnceForEveryReplicaThatChangedInAWindow(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		journal := openJournal(t, t.TempDir(), nil)
		var observations atomic.Int32
		recorder := &Recorder{Journal: journal, Observe: func() v1.RuntimeContainers {
			observations.Add(1)
			return v1.RuntimeContainers{Healthy: true, Containers: []v1.ContainerStatus{*status("r-a", v1.PhaseRunning, 0),
				*status("r-b", v1.PhaseRunning, 0), *status("r-c", v1.PhaseRunning, 0)}}
		}}
		for _, replica := range []string{"r-c", "r-a", "r-b", "r-a"} {
			recorder.Changed(replica)
		}
		<-journal.Wakeups()
		synctest.Wait()
		if got := observations.Load(); got != 1 {
			t.Fatalf("%d observations for one window", got)
		}
		if got := len(journal.Snapshot().Containers); got != 3 {
			t.Fatalf("%d of 3 changes recorded", got)
		}
	})
}

func TestRecorderSyncRecordsRemovalsOnlyOnceTheReconcilerSynced(t *testing.T) {
	journal := openJournal(t, t.TempDir(), nil)
	record(t, journal, "r-gone", status("r-gone", v1.PhaseRunning, 0))
	synced := false
	recorder := &Recorder{Journal: journal, Synced: func() bool { return synced }, Observe: func() v1.RuntimeContainers {
		return v1.RuntimeContainers{Containers: []v1.ContainerStatus{*status("r-a", v1.PhaseRunning, 0)}}
	}}
	recorder.Sync()
	if _, sequence, _ := journal.Position(); sequence != 2 {
		t.Fatalf("before the reconciler synced: sequence %d", sequence)
	}
	synced = true
	recorder.Sync()
	snapshot := journal.Snapshot()
	if snapshot.Sequence != 3 || len(snapshot.Containers) != 1 || snapshot.Containers[0].ID != "r-a" {
		t.Fatalf("after it synced: %+v", snapshot)
	}
}

// controlPlane is report.runtime's API side in memory: a batch applies only when it follows the stored sequence, a
// gap or another epoch is 409, a heartbeat whose digest differs asks for a snapshot.
type controlPlane struct {
	mu        sync.Mutex
	epoch     string
	sequence  int64
	digest    string
	state     map[string]v1.ContainerStatus
	applied   []int64
	snapshots int
	beats     int
	// loseNext drops the answer to the next report the control plane applied, as a connection that broke.
	loseNext bool
}

func (c *controlPlane) post(_ context.Context, body []byte) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var report v1.RuntimeReport
	if err := v1.Decode(body, &report); err != nil {
		return nil, err
	}
	answer := v1.RuntimeRecorded{}
	switch report.Kind {
	case v1.RuntimeReportSnapshot:
		c.snapshots++
		c.epoch, c.sequence, c.digest, c.state = report.Epoch, report.Sequence, report.Digest, stateOf(report.Containers)
	case v1.RuntimeReportEvents:
		if report.Epoch != c.epoch || report.Events[0].Sequence > c.sequence+1 {
			return nil, &identity.RefusedError{Status: http.StatusConflict, Reason: "gap"}
		}
		for _, event := range report.Events {
			if event.Sequence > c.sequence {
				applyEvent(c.state, event)
				c.applied = append(c.applied, event.Sequence)
				c.sequence = event.Sequence
			}
		}
		c.digest = report.Digest
	case v1.RuntimeReportHeartbeat:
		c.beats++
		if report.Epoch != c.epoch {
			return nil, &identity.RefusedError{Status: http.StatusConflict, Reason: "epoch"}
		}
		answer.Snapshot = report.Sequence == c.sequence && report.Digest != c.digest
	}
	answer.Sequence = c.sequence
	if c.loseNext {
		c.loseNext = false
		return nil, errors.New("the connection broke")
	}
	return v1.Encode(answer)
}

func TestReporterSendsEventsSnapshotsAndHeartbeats(t *testing.T) {
	journal := openJournal(t, t.TempDir(), nil)
	containers := []v1.ContainerStatus{*status("r-a", v1.PhasePulling, 0)}
	recorder := &Recorder{Journal: journal, Observe: func() v1.RuntimeContainers {
		return v1.RuntimeContainers{Healthy: true, Containers: containers}
	}}
	plane := &controlPlane{state: map[string]v1.ContainerStatus{}}
	reporter := &Reporter{Journal: journal, Recorder: recorder, Post: plane.post}
	ctx := context.Background()

	// The control plane holds no epoch: the first events answer 409, and a snapshot follows.
	record(t, journal, "r-a", status("r-a", v1.PhasePulling, 0))
	if err := reporter.Round(ctx, false); err != nil {
		t.Fatal(err)
	}
	if plane.snapshots != 1 || plane.sequence != 1 || plane.state["r-a"].Phase != v1.PhasePulling {
		t.Fatalf("after the first round: %+v", plane)
	}

	// Events follow the stored sequence; a lost answer resends the batch once, and the control plane takes it once.
	record(t, journal, "r-a", status("r-a", v1.PhaseRunning, 0))
	record(t, journal, "r-a", status("r-a", v1.PhaseBackoff, 1))
	plane.loseNext = true
	if err := reporter.Round(ctx, false); err == nil {
		t.Fatal("a lost answer was taken as an answer")
	}
	if err := reporter.Round(ctx, false); err != nil {
		t.Fatal(err)
	}
	if len(plane.applied) != 2 || plane.applied[0] != 2 || plane.applied[1] != 3 || plane.snapshots != 1 {
		t.Fatalf("applied %v, snapshots %d", plane.applied, plane.snapshots)
	}

	// A heartbeat syncs every container first (r-a is RUNNING again), then beats; its digest matches.
	containers = []v1.ContainerStatus{*status("r-a", v1.PhaseRunning, 0)}
	if err := reporter.Round(ctx, true); err != nil {
		t.Fatal(err)
	}
	if plane.beats != 1 || plane.sequence != 4 || plane.state["r-a"].Phase != v1.PhaseRunning || plane.snapshots != 1 {
		t.Fatalf("after the heartbeat: %+v", plane)
	}

	// A digest that differs from the control plane's asks for a snapshot.
	plane.digest = "0000"
	if err := reporter.Round(ctx, true); err != nil {
		t.Fatal(err)
	}
	if plane.snapshots != 2 {
		t.Fatalf("a differing digest made %d snapshots", plane.snapshots)
	}
}

func TestAnotherDocumentGoesOutWithAHeartbeatAtOnce(t *testing.T) {
	reconciler := newTestReconciler(t, newFakeRuntime())
	revised := make(chan struct{}, 1)
	reconciler.OnRevision = func() { revised <- struct{}{} }
	journal := openJournal(t, t.TempDir(), nil)
	beats := make(chan string, 10)
	reporter := &Reporter{Journal: journal, Recorder: &Recorder{Journal: journal, Observe: reconciler.Status},
		Every: time.Hour, Revised: revised,
		Post: func(_ context.Context, body []byte) ([]byte, error) {
			var report v1.RuntimeReport
			if err := v1.Decode(body, &report); err != nil {
				return nil, err
			}
			revision := "none"
			if report.Revisions.Workloads != nil {
				revision = *report.Revisions.Workloads
			}
			beats <- revision
			return v1.Encode(v1.RuntimeRecorded{Sequence: report.Sequence})
		}}
	welcomed := make(chan struct{})
	close(welcomed)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		reporter.Run(ctx, welcomed)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	// The heartbeat period is an hour: after the first, only another document asks for one.
	names := func(want string) {
		t.Helper()
		eventually(t, "a heartbeat", func() bool { return len(beats) > 0 })
		if got := <-beats; got != want {
			t.Fatalf("a heartbeat named %s, not %s", got, want)
		}
	}
	names("none")
	apply(t, reconciler, "1")
	names("1")
	apply(t, reconciler, "1")
	apply(t, reconciler, "2")
	names("2")
}
