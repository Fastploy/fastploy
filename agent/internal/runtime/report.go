package runtime

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	// coalesceWindow is how long the containers' changes gather before the latest of each becomes one event.
	coalesceWindow = 250 * time.Millisecond
	// heartbeatEvery is how often the Agent sends a heartbeat, and compares every container with the journal.
	heartbeatEvery = 15 * time.Second
	// retryEvery spaces the tries of a report the control plane did not take.
	retryEvery = 5 * time.Second
	// batchEvents is the most events one report carries.
	batchEvents = 500
)

// Recorder turns the reconciler's changes into the journal's events: a container's changes within the coalescing
// window become one event with its latest state, and Sync compares every container with the journal's state.
type Recorder struct {
	Journal *Journal
	// Observe is what the runtime holds now: Reconciler.Status.
	Observe func() v1.RuntimeContainers
	// Synced says whether the reconciler holds a supervisor for every Replica of its document yet; before that a
	// Replica missing from Observe is no removal.
	Synced func() bool
	// Window is the coalescing window; 250 ms when zero.
	Window time.Duration

	// recording makes one observation at a time reach the journal, so an older one never replaces a newer one.
	recording sync.Mutex
	mu        sync.Mutex
	// pending are the Replicas that changed in the window that is open; empty while none is.
	pending map[string]bool
}

// Changed says a Replica's container changed. The first change opens a window, and one observation at its end records
// every Replica that changed in it.
func (r *Recorder) Changed(replica string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.pending) > 0 {
		r.pending[replica] = true
		return
	}
	r.pending = map[string]bool{replica: true}
	window := r.Window
	if window == 0 {
		window = coalesceWindow
	}
	time.AfterFunc(window, r.flush)
}

func (r *Recorder) flush() {
	r.recording.Lock()
	defer r.recording.Unlock()
	r.mu.Lock()
	changed := r.pending
	r.pending = nil
	r.mu.Unlock()
	observed := r.Observe()
	for _, replica := range slices.Sorted(maps.Keys(changed)) {
		r.record(replica, observed)
	}
}

func (r *Recorder) record(replica string, observed v1.RuntimeContainers) {
	var container *v1.ContainerStatus
	for i := range observed.Containers {
		if observed.Containers[i].ID == replica {
			container = &observed.Containers[i]
		}
	}
	if container == nil && !r.synced() {
		return
	}
	if _, err := r.Journal.Record(replica, container); err != nil {
		slog.Error("a container's change was not journalled", "replica", replica, "error", err)
	}
}

func (r *Recorder) synced() bool { return r.Synced == nil || r.Synced() }

// Sync records every container that differs from the journal's state, and the removal of each the runtime no longer
// holds, but for those whose coalescing window is open. It answers what it observed.
func (r *Recorder) Sync() v1.RuntimeContainers {
	r.recording.Lock()
	defer r.recording.Unlock()
	observed := r.Observe()
	r.mu.Lock()
	// A Replica whose window is open is recorded when it ends, so its changes stay one event.
	seen := maps.Clone(r.pending)
	r.mu.Unlock()
	if seen == nil {
		seen = map[string]bool{}
	}
	for _, container := range observed.Containers {
		if !seen[container.ID] {
			seen[container.ID] = true
			r.record(container.ID, observed)
		}
	}
	if !r.synced() {
		return observed
	}
	for _, container := range r.Journal.Snapshot().Containers {
		if !seen[container.ID] {
			r.record(container.ID, observed)
		}
	}
	return observed
}

// Reporter sends report.runtime: the journal's events as they come, a heartbeat every 15 seconds, whenever a Cron
// run waits for a fresh round trip (Lease.RoundTripWanted), whenever one started or ended (CronRuns.Moved) and whenever
// another document was applied (Reconciler.OnRevision), and a snapshot when the control plane answers 409 (a gap or an epoch it does not hold), asks for one, or the journal lost
// events.
type Reporter struct {
	Journal  *Journal
	Recorder *Recorder
	// Post sends a report and answers the control plane's answer to a 200, or its refusal (*identity.RefusedError).
	Post func(ctx context.Context, body []byte) ([]byte, error)
	Now  func() time.Time
	// Pressure reads what the Server runs short of, sent with every report; ReadPressure when nil.
	Pressure func() v1.RuntimePressure
	// Every is the heartbeat's period and Retry the wait after a report that failed; 15 and 5 seconds when zero.
	Every time.Duration
	Retry time.Duration
	// Lease is what each heartbeat tells of the lease and what renews it; a heartbeat without one reports nothing of
	// it.
	Lease *Lease
	// Runs are the Runs of Cron jobs each heartbeat carries until the control plane took them (Cron); nil sends none.
	Runs CronRuns
	// Revised receives after another document was applied (Reconciler.OnRevision); nil never does.
	Revised <-chan struct{}

	snapshotWanted bool
}

// CronRuns are the Runs of Cron jobs a heartbeat carries (Cron.Pending) and what the control plane took of them
// (Cron.Recorded).
type CronRuns interface {
	Pending() []v1.CronRun
	Recorded(sent []v1.CronRun)
	Moved() <-chan struct{}
}

// Run reports once the session's first welcome arrived, until ctx ends.
func (s *Reporter) Run(ctx context.Context, welcomed <-chan struct{}) {
	select {
	case <-ctx.Done():
		return
	case <-welcomed:
	}
	every, retry := durationOr(s.Every, heartbeatEvery), durationOr(s.Retry, retryEvery)
	heartbeat := time.NewTicker(every)
	defer heartbeat.Stop()
	beat := true
	for {
		var wait <-chan time.Time
		if err := s.Round(ctx, beat); err != nil {
			if ctx.Err() != nil {
				return
			}
			slog.Warn("the runtime report was not taken; trying again", "error", err)
			// A heartbeat that was not taken is sent again with the retry, and so are the Runs it carried.
			wait = time.After(retry)
		} else {
			beat = false
		}
		// A Cron run waiting for a fresh round trip gets a heartbeat now, unless the last report failed: the retry
		// comes first.
		var wanted, moved, revised <-chan struct{}
		if s.Lease != nil && wait == nil {
			wanted = s.Lease.RoundTripWanted()
		}
		if s.Runs != nil && wait == nil {
			moved = s.Runs.Moved()
		}
		if wait == nil {
			revised = s.Revised
		}
		select {
		case <-ctx.Done():
			return
		case <-s.Journal.Wakeups():
		case <-heartbeat.C:
			beat = true
		case <-wanted:
			beat = true
		case <-moved:
			beat = true
		case <-revised:
			beat = true
		case <-wait:
		}
	}
}

func durationOr(d, otherwise time.Duration) time.Duration {
	if d == 0 {
		return otherwise
	}
	return d
}

// Round sends what the journal holds, a snapshot first when one is wanted, and with beat a heartbeat after it.
func (s *Reporter) Round(ctx context.Context, beat bool) error {
	var observed v1.RuntimeContainers
	if beat {
		observed = s.Recorder.Sync()
	}
	if err := s.drain(ctx); err != nil {
		return err
	}
	if !beat {
		return nil
	}
	epoch, sequence, digest := s.Journal.Position()
	heartbeat := s.report(v1.RuntimeReportHeartbeat, epoch, sequence, digest, observed)
	heartbeat.Lease = &v1.LeaseReport{Contacts: []v1.LeaseContact{}, Epochs: []v1.LeaseEpoch{}}
	var sent time.Duration
	if s.Lease != nil {
		// The lease counts from the moment the heartbeat leaves, so the Agent's deadline falls before T0 + L.
		sent = s.Lease.Clock()
		*heartbeat.Lease = s.Lease.Report()
	}
	if s.Runs != nil {
		heartbeat.CronRuns = s.Runs.Pending()
	}
	answer, err := s.send(ctx, heartbeat)
	if isConflict(err) {
		s.snapshotWanted = true
	} else if err != nil {
		return err
	} else {
		// The control plane recorded the Runs in the heartbeat's transaction.
		if s.Runs != nil {
			s.Runs.Recorded(heartbeat.CronRuns)
		}
		if answer.Snapshot {
			s.snapshotWanted = true
		}
	}
	if err == nil && answer.Lease != nil && s.Lease != nil {
		s.Lease.Renewed(sent, *answer.Lease)
	}
	return s.drain(ctx)
}

// drain sends a snapshot when one is wanted, then the events until none are left.
func (s *Reporter) drain(ctx context.Context) error {
	for {
		batch := s.Journal.Next(batchEvents)
		if s.snapshotWanted || batch.Lost {
			if err := s.sendSnapshot(ctx); err != nil {
				return err
			}
			continue
		}
		if len(batch.Events) == 0 {
			return nil
		}
		last := batch.Events[len(batch.Events)-1].Sequence
		report := s.report(v1.RuntimeReportEvents, batch.Epoch, last, batch.Digest, s.Recorder.Observe())
		report.Events = batch.Events
		answer, err := s.send(ctx, report)
		if isConflict(err) {
			s.snapshotWanted = true
			continue
		}
		if err != nil {
			return err
		}
		if err := s.Journal.Acknowledge(last); err != nil {
			return fmt.Errorf("the event journal: %w", err)
		}
		s.snapshotWanted = answer.Snapshot
	}
}

func (s *Reporter) sendSnapshot(ctx context.Context) error {
	observed := s.Recorder.Sync()
	snapshot := s.Journal.Snapshot()
	report := s.report(v1.RuntimeReportSnapshot, snapshot.Epoch, snapshot.Sequence, snapshot.Digest, observed)
	report.Containers = snapshot.Containers
	if _, err := s.send(ctx, report); err != nil {
		return err
	}
	s.snapshotWanted = false
	if err := s.Journal.AcknowledgeSnapshot(snapshot); err != nil {
		return fmt.Errorf("the event journal: %w", err)
	}
	slog.Info("the runtime's snapshot was taken", "epoch", snapshot.Epoch, "sequence", snapshot.Sequence,
		"containers", len(snapshot.Containers))
	return nil
}

func (s *Reporter) report(kind, epoch string, sequence int64, digest string, observed v1.RuntimeContainers) v1.RuntimeReport {
	now := time.Now
	if s.Now != nil {
		now = s.Now
	}
	pressure := ReadPressure
	if s.Pressure != nil {
		pressure = s.Pressure
	}
	return v1.RuntimeReport{Kind: kind, Epoch: epoch, Sequence: sequence, SentAt: now().UTC(), Healthy: observed.Healthy,
		Pressure: pressure(), Digest: digest, Revisions: v1.RuntimeRevisions{Workloads: observed.Revision}, Events: []v1.RuntimeEvent{},
		Containers: []v1.ContainerStatus{}, CronRuns: []v1.CronRun{}}
}

func (s *Reporter) send(ctx context.Context, report v1.RuntimeReport) (v1.RuntimeRecorded, error) {
	var answer v1.RuntimeRecorded
	body, err := v1.Encode(report)
	if err != nil {
		return answer, err
	}
	data, err := s.Post(ctx, body)
	if err != nil {
		return answer, err
	}
	if err := v1.Decode(data, &answer); err != nil {
		return answer, fmt.Errorf("the answer to the runtime report: %w", err)
	}
	return answer, nil
}

func isConflict(err error) bool {
	var refused *identity.RefusedError
	return errors.As(err, &refused) && refused.Status == http.StatusConflict
}
