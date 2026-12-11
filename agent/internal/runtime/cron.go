package runtime

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	// cronLate is how late a Run may start: a due time further back is skipped and reported.
	cronLate = 5 * time.Minute
	// cronCheckEvery is how often Cron looks for due times and fences.
	cronCheckEvery = time.Second
	// maxReportedRuns bounds the Runs one heartbeat carries.
	maxReportedRuns = 200
	// maxKeptRuns bounds the Runs kept for the control plane: past it, the oldest that ended go, and the log says so.
	maxKeptRuns = 10_000
)

// errCronRunning is a Run of a Cron job refused because another task of the job runs.
var errCronRunning = errors.New("a run of this cron job is still running on this Server")

// CronLease is what Cron asks of the Server's lease (Lease).
type CronLease interface {
	Allowed(workload string) bool
	MayFire(workload string, due time.Duration) bool
	Fenced() map[string]string
}

// CronWorkload is a Cron job's fenceable workload.
func CronWorkload(job string) string { return "cron:" + job }

// cronTask is the task a Run of job runs: the job's spec and command, its timeout.
func cronTask(job v1.CronJob, id string) v1.TaskRun {
	return v1.TaskRun{ID: id, App: job.App, Environment: job.Environment, Priority: job.Priority, Spec: job.Spec,
		TimeoutSeconds: job.TimeoutSeconds, CronJob: &job.ID, Sidecars: []v1.TaskSidecar{}, Role: v1.RoleTask}
}

// Cron fires the Cron jobs of the applied workloads document, with or without the control plane:
//
//   - Each due time after the job's Since, on the Server's UTC clock, starts one Run, a task (Tasks.Start) of the
//     job's spec, unless a Run of the job still goes on (skipped), or it is more than 5 minutes late (skipped).
//   - A Run starts only under the lease: Lease.Allowed, and with a non-empty takeover set a round trip that started at
//     or after the due time (Lease.MayFire), which asks for a heartbeat at once when there is none yet. Without one
//     within P of the due time, the Run is skipped.
//   - A Run in progress of a job the lease no longer allows, or that a new document no longer gives this Server, is
//     stopped: its stop signal, at most G, then SIGKILL (Tasks.Fence).
//   - Every Run, skipped or started, is kept in Directory/cron.json with the last due time handled, written before a
//     Run starts, so an Agent restart neither repeats nor loses one; a Run the restarted Agent finds no container of
//     is reported Lost. Each heartbeat carries the Runs the control plane has not taken (Pending, Recorded).
//
// The due times are on the Server's wall clock, as cron's are; the lease's times stay on the boot clock (Boot).
type Cron struct {
	Tasks *Tasks
	// Lease is the Server's lease; nil fires without one.
	Lease CronLease
	// Jobs are the applied document's Cron jobs and its ownership, and false before there is one: Cron does nothing
	// until then (Reconciler.CronJobs).
	Jobs func() ([]v1.CronJob, []v1.OwnershipEpoch, bool)
	// Now is the wall clock, Boot the clock the lease counts on (BootClock).
	Now       func() time.Time
	Boot      func() time.Duration
	Directory string
	// NewID names a Run; a random UUID when nil.
	NewID func() string

	mu    sync.Mutex
	state cronState
	// from is when Load found the state damaged, zero otherwise: which due times before it ran is unknown, and none
	// runs twice.
	from time.Time
	wake chan struct{}
	once sync.Once
}

// cronState is Directory/cron.json.
type cronState struct {
	// Due is the last due time handled of each job this Server owns: fired, or skipped.
	Due map[string]time.Time `json:"due"`
	// Runs are the Runs the control plane has not taken in their latest state, and the Runs in progress.
	Runs map[string]cronRecord `json:"runs"`
	// Tasks are the tasks of the Runs in progress, which a restarted Agent adopts.
	Tasks map[string]v1.TaskRun `json:"tasks"`
}

// cronRecord is a Run and whether the control plane took it as it stands.
type cronRecord struct {
	Run      v1.CronRun `json:"run"`
	Recorded bool       `json:"recorded"`
}

func (c *Cron) init() {
	c.once.Do(func() {
		c.wake = make(chan struct{}, 1)
		if c.Now == nil {
			c.Now = time.Now
		}
		if c.Boot == nil {
			c.Boot = BootClock
		}
		if c.NewID == nil {
			c.NewID = newRunID
		}
		c.state = cronState{Due: map[string]time.Time{}, Runs: map[string]cronRecord{}, Tasks: map[string]v1.TaskRun{}}
	})
}

func (c *Cron) path() string { return filepath.Join(c.Directory, "cron.json") }

// Load reads what an earlier Agent kept.
func (c *Cron) Load() error {
	c.init()
	c.mu.Lock()
	defer c.mu.Unlock()
	var kept cronState
	err := readJSON(c.path(), &kept)
	if errors.Is(err, statefile.ErrDamaged) {
		slog.Error("the Cron jobs' state is damaged: each job goes on with its next due time", "error", err)
		c.from = c.Now().UTC()
		return nil
	}
	if err != nil {
		return err
	}
	if kept.Due != nil {
		c.state.Due = kept.Due
	}
	if kept.Runs != nil {
		c.state.Runs = kept.Runs
	}
	if kept.Tasks != nil {
		c.state.Tasks = kept.Tasks
	}
	return nil
}

// Resume adopts the Runs a previous Agent left in progress; one without a container ended unseen, and is reported
// Lost.
func (c *Cron) Resume(ctx context.Context) {
	c.init()
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.state.Tasks) == 0 {
		return
	}
	containers, err := c.Tasks.Reconciler.Runtime.List(ctx)
	if err != nil {
		slog.Error("the Runs of Cron jobs a previous Agent left were not found", "error", err)
		return
	}
	for id, run := range c.state.Tasks {
		record := c.state.Runs[id]
		if c.Tasks.Adopt(ctx, run, record.Run.Job, containers, c.ended(id)) {
			slog.Info("adopted a Run of a Cron job", "run", id, "job", record.Run.Job)
			continue
		}
		delete(c.state.Tasks, id)
		finished := c.Now().UTC()
		record.Run.State, record.Run.FinishedAt, record.Run.Lost = v1.CronRunFailed, &finished, true
		record.Run.Error = new("The Server lost it before Fastploy saw how it ended.")
		c.put(record.Run)
	}
	c.save()
}

// Run fires and fences every second, and at once after a document changed, until ctx ends.
func (c *Cron) Run(ctx context.Context) {
	c.init()
	ticker := time.NewTicker(cronCheckEvery)
	defer ticker.Stop()
	for {
		c.Tick(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-c.wake:
		}
	}
}

// Tick fences the Runs the lease no longer allows, then handles every due time up to now.
func (c *Cron) Tick(ctx context.Context) {
	c.init()
	c.fence()
	jobs, ownership, applied := c.Jobs()
	if !applied {
		return
	}
	now := c.Now().UTC()
	c.mu.Lock()
	defer c.mu.Unlock()
	owned := map[string]bool{}
	for _, entry := range ownership {
		owned[entry.Workload] = true
	}
	changed := false
	active := map[string]bool{}
	for _, job := range jobs {
		active[job.ID] = true
		if c.consider(ctx, job, epochOf(ownership, job.ID), now) {
			changed = true
		}
	}
	for job := range c.state.Due {
		switch {
		case !owned[CronWorkload(job)]:
			// The job is no longer this Server's.
			delete(c.state.Due, job)
			changed = true
		case !active[job]:
			// Paused (its App stopped or the job suspended): nothing piles up to report once it runs again.
			c.state.Due[job] = now
			changed = true
		}
	}
	if changed {
		c.save()
	}
}

func epochOf(ownership []v1.OwnershipEpoch, job string) int64 {
	for _, entry := range ownership {
		if entry.Workload == CronWorkload(job) {
			return entry.Epoch
		}
	}
	return 0
}

// consider handles the job's due times up to now: those more than 5 minutes late are skipped as one record, and the
// first within 5 minutes is fired or skipped, unless it waits for a round trip. It says whether anything changed.
func (c *Cron) consider(ctx context.Context, job v1.CronJob, epoch int64, now time.Time) bool {
	schedule, err := ParseSchedule(job.Schedule)
	if err != nil {
		return false
	}
	last, known := c.state.Due[job.ID]
	if !known {
		last = c.from
	}
	if last.Before(job.Since) {
		last = job.Since.UTC()
	}
	start := last
	var late []time.Time
	for {
		due := schedule.Next(last)
		if due.IsZero() || due.After(now) {
			break
		}
		if now.Sub(due) > cronLate {
			late = append(late, due)
			last = due
			continue
		}
		if !c.fire(ctx, job, epoch, due, now) {
			break
		}
		last = due
	}
	if len(late) > 0 {
		c.skipLate(job, epoch, late, now)
	}
	c.state.Due[job.ID] = last
	return !known || !last.Equal(start) || len(late) > 0
}

// skipLate records the due times that passed more than 5 minutes ago as one skipped record.
func (c *Cron) skipLate(job v1.CronJob, epoch int64, late []time.Time, now time.Time) {
	reason := "it was more than 5 minutes late"
	if len(late) > 1 {
		reason = fmt.Sprintf("it and the next %d due times, up to %s, were more than 5 minutes late", len(late)-1,
			late[len(late)-1].Format(time.RFC3339))
	}
	run := c.record(job, epoch, late[0])
	run.State, run.Skipped, run.FinishedAt, run.Error = v1.CronRunSkipped, len(late), &now, &reason
	c.put(run)
	slog.Warn("Runs of a Cron job were skipped", "job", job.ID, "due", late[0], "skipped", len(late), "reason", reason)
}

// fire starts the Run due at due, or skips it; it answers false while it waits for a round trip within P.
func (c *Cron) fire(ctx context.Context, job v1.CronJob, epoch int64, due, now time.Time) bool {
	workload := CronWorkload(job.ID)
	if c.Tasks.Running(job.ID) {
		c.skip(job, epoch, due, now, "the previous run was still running")
		return true
	}
	if c.Lease != nil && !c.Lease.Allowed(workload) {
		if now.Sub(due) <= ProbeEvery {
			return false
		}
		c.skip(job, epoch, due, now, "this Server may not run it now: "+c.fenceReason(workload))
		return true
	}
	if c.Lease != nil && !c.Lease.MayFire(workload, c.Boot()-now.Sub(due)) {
		if now.Sub(due) <= ProbeEvery {
			return false
		}
		c.skip(job, epoch, due, now, fmt.Sprintf(
			"no heartbeat answer and no Server of the takeover set answered within %s of its time", ProbeEvery))
		return true
	}
	id := c.NewID()
	run := c.recordAs(id, job, epoch, due)
	run.State, run.StartedAt = v1.CronRunRunning, &now
	task := cronTask(job, id)
	// The Run and its due time are on disk before it starts: a restart neither repeats nor forgets it.
	c.put(run)
	c.state.Tasks[id] = task
	c.state.Due[job.ID] = due
	c.save()
	if err := c.Tasks.Start(ctx, task, job.ID, c.ended(id)); err != nil {
		delete(c.state.Tasks, id)
		delete(c.state.Runs, id)
		if errors.Is(err, errCronRunning) {
			c.skip(job, epoch, due, now, "the previous run was still running")
			return true
		}
		run.State, run.FinishedAt, run.Error = v1.CronRunFailed, &now, new(capitalized(err.Error()))
		c.put(run)
	}
	slog.Info("a Cron job's Run started", "job", job.ID, "run", id, "due", due)
	return true
}

func (c *Cron) skip(job v1.CronJob, epoch int64, due, now time.Time, reason string) {
	run := c.record(job, epoch, due)
	run.State, run.Skipped, run.FinishedAt, run.Error = v1.CronRunSkipped, 1, &now, &reason
	c.put(run)
	slog.Warn("a Cron job's Run was skipped", "job", job.ID, "due", due, "reason", reason)
}

func (c *Cron) record(job v1.CronJob, epoch int64, due time.Time) v1.CronRun {
	return c.recordAs(c.NewID(), job, epoch, due)
}

func (c *Cron) recordAs(id string, job v1.CronJob, epoch int64, due time.Time) v1.CronRun {
	return v1.CronRun{ID: id, Job: job.ID, App: job.App, Epoch: epoch, Command: job.Command, DueAt: due,
		TimeoutSeconds: job.TimeoutSeconds}
}

func (c *Cron) fenceReason(workload string) string {
	if c.Lease != nil {
		if reason, ok := c.Lease.Fenced()[workload]; ok {
			return reason
		}
	}
	return "it does not hold the job"
}

// ended is told how the Run id's task ended.
func (c *Cron) ended(id string) func(work.Outcome) {
	return func(outcome work.Outcome) {
		c.mu.Lock()
		defer c.mu.Unlock()
		delete(c.state.Tasks, id)
		record, ok := c.state.Runs[id]
		if !ok {
			return
		}
		run := record.Run
		finished := c.Now().UTC()
		run.FinishedAt = &finished
		run.State = v1.CronRunSucceeded
		if outcome.State != v1.ResultSucceeded {
			run.State = v1.CronRunFailed
			run.Error = new(outcome.Error)
		}
		if result, ok := outcome.Data.(v1.TaskResult); ok {
			run.ExitCode, run.OOMKilled, run.TimedOut = result.ExitCode, result.OOMKilled, result.TimedOut
			run.Cancelled, run.Fenced = result.Cancelled, result.Fenced
		}
		c.put(run)
		c.save()
		slog.Info("a Cron job's Run ended", "job", run.Job, "run", id, "state", run.State)
	}
}

// fence stops every Run in progress of a job the lease no longer allows.
func (c *Cron) fence() {
	if c.Lease == nil {
		return
	}
	for _, job := range c.Tasks.RunningJobs() {
		workload := CronWorkload(job)
		if !c.Lease.Allowed(workload) {
			c.Tasks.Fence(job, c.fenceReason(workload))
		}
	}
}

// Admit refuses a Run now of a job the lease does not allow.
func (c *Cron) Admit(job string) error {
	workload := CronWorkload(job)
	if c.Lease != nil && !c.Lease.Allowed(workload) {
		return fmt.Errorf("this Server may not run this cron job now: %s", c.fenceReason(workload))
	}
	return nil
}

// Released stops every Run of a job the document no longer gives this Server, and returns once they ended or ctx
// ended: the document is acknowledged only then, so the job's next Server never overlaps this one.
func (c *Cron) Released(ctx context.Context, document v1.WorkloadsDesired) {
	c.init()
	owned := map[string]bool{}
	for _, entry := range document.Ownership {
		owned[entry.Workload] = true
	}
	var stopping []<-chan struct{}
	for _, job := range c.Tasks.RunningJobs() {
		if !owned[CronWorkload(job)] {
			stopping = append(stopping, c.Tasks.Fence(job, "the job moved to another Server or was deleted")...)
		}
	}
	for _, done := range stopping {
		select {
		case <-done:
		case <-ctx.Done():
			return
		}
	}
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

// Pending are the Runs the control plane has not taken as they stand, by due time, at most maxReportedRuns.
func (c *Cron) Pending() []v1.CronRun {
	c.init()
	c.mu.Lock()
	defer c.mu.Unlock()
	runs := []v1.CronRun{}
	for _, record := range c.state.Runs {
		if !record.Recorded {
			runs = append(runs, record.Run)
		}
	}
	slices.SortFunc(runs, func(a, b v1.CronRun) int { return cmp.Or(a.DueAt.Compare(b.DueAt), cmp.Compare(a.ID, b.ID)) })
	return runs[:min(len(runs), maxReportedRuns)]
}

// Recorded takes the control plane's acknowledgement of the Runs a heartbeat carried: a Run that ended is forgotten,
// one in progress kept until it ends. A Run that changed since it was sent is sent again.
func (c *Cron) Recorded(sent []v1.CronRun) {
	if len(sent) == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, run := range sent {
		record, ok := c.state.Runs[run.ID]
		if !ok || !reflect.DeepEqual(record.Run, run) {
			continue
		}
		if run.State == v1.CronRunRunning {
			c.state.Runs[run.ID] = cronRecord{Run: run, Recorded: true}
		} else {
			delete(c.state.Runs, run.ID)
		}
	}
	c.save()
}

// put keeps a Run's new state for the control plane, dropping the oldest ended Runs past maxKeptRuns.
func (c *Cron) put(run v1.CronRun) {
	c.state.Runs[run.ID] = cronRecord{Run: run}
	excess := len(c.state.Runs) - maxKeptRuns
	if excess <= 0 {
		return
	}
	ended := slices.DeleteFunc(slices.Collect(maps.Values(c.state.Runs)), func(r cronRecord) bool {
		return r.Run.State == v1.CronRunRunning
	})
	slices.SortFunc(ended, func(a, b cronRecord) int { return a.Run.DueAt.Compare(b.Run.DueAt) })
	for _, record := range ended[:min(excess, len(ended))] {
		delete(c.state.Runs, record.Run.ID)
	}
	slog.Error("Runs of Cron jobs the control plane never took were dropped", "dropped", min(excess, len(ended)))
}

// save writes cron.json, synced. A failure is logged; the state in memory still holds.
func (c *Cron) save() {
	data, err := v1.Encode(c.state)
	if err == nil {
		err = os.MkdirAll(c.Directory, 0o700)
	}
	if err == nil {
		err = statefile.Write(c.path(), data, 0o600)
	}
	if err != nil {
		slog.Error("the Cron jobs' state was not kept", "error", err)
	}
}

// newRunID is a random UUID, which names a Run in the API and its container on the Server.
func newRunID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
