package runtime

import (
	"context"
	"encoding/json"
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
)

func TestSchedulesFallDueAsCronSays(t *testing.T) {
	at := func(text string) time.Time {
		parsed, err := time.Parse(time.RFC3339, text)
		if err != nil {
			t.Fatal(err)
		}
		return parsed
	}
	for _, c := range []struct{ schedule, after, next string }{
		{"*/15 * * * *", "2026-12-04T10:00:00Z", "2026-12-04T10:15:00Z"},
		{"*/15 * * * *", "2026-12-04T10:14:59Z", "2026-12-04T10:15:00Z"},
		{"5/20 * * * *", "2026-12-04T10:30:00Z", "2026-12-04T10:45:00Z"},
		{"0 3 * * *", "2026-12-04T03:00:00Z", "2026-12-05T03:00:00Z"},
		{"0 0 * * 0", "2026-12-04T10:00:00Z", "2026-12-06T00:00:00Z"},
		{"0 0 1,15 * *", "2026-12-02T00:00:00Z", "2026-12-15T00:00:00Z"},
		// Both day fields restricted: either one makes the day due, as in cron.
		{"0 0 13 * 5", "2026-12-04T10:00:00Z", "2026-12-11T00:00:00Z"},
		{"0 0 29 2 *", "2026-03-01T00:00:00Z", "2028-02-29T00:00:00Z"},
		{"30 1-3/2 * 1-6 *", "2026-12-04T10:00:00Z", "2027-01-01T01:30:00Z"},
	} {
		schedule, err := ParseSchedule(c.schedule)
		if err != nil {
			t.Fatalf("%s: %v", c.schedule, err)
		}
		if next := schedule.Next(at(c.after)); !next.Equal(at(c.next)) {
			t.Errorf("%s after %s: %s, want %s", c.schedule, c.after, next, c.next)
		}
	}
	never, _ := ParseSchedule("0 0 30 2 *")
	if next := never.Next(at("2026-12-04T10:00:00Z")); !next.IsZero() {
		t.Errorf("30 February fell due at %s", next)
	}
	for _, bad := range []string{"* * * *", "60 * * * *", "* * 0 * *", "* * * * 7", "*/0 * * * *", "5-1 * * * *",
		"L * * * *", "+5 * * * *"} {
		if _, err := ParseSchedule(bad); err == nil {
			t.Errorf("%q was taken", bad)
		}
	}
}

// fakeLease is the lease as a test sets it.
type fakeLease struct {
	mu      sync.Mutex
	denied  map[string]string
	fresh   bool
	asked   []time.Duration
	members bool
}

func (l *fakeLease) Allowed(workload string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	_, denied := l.denied[workload]
	return !denied
}

func (l *fakeLease) MayFire(workload string, due time.Duration) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.asked = append(l.asked, due)
	_, denied := l.denied[workload]
	return !denied && (!l.members || l.fresh)
}

func (l *fakeLease) Fenced() map[string]string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.denied
}

func (l *fakeLease) set(change func(*fakeLease)) {
	l.mu.Lock()
	defer l.mu.Unlock()
	change(l)
}

// cronTest is a Cron with a fake runtime, lease and clock: the boot clock counts from boot on the wall clock.
type cronTest struct {
	t      *testing.T
	fake   *fakeRuntime
	tasks  *Tasks
	lease  *fakeLease
	cron   *Cron
	ctx    context.Context
	cancel context.CancelFunc
	mu     sync.Mutex
	now    time.Time
	boot   time.Time
	jobs   []v1.CronJob
	owned  []v1.OwnershipEpoch
	nextID int
}

var cronStart = time.Date(2026, 12, 4, 9, 59, 30, 0, time.UTC)

func newCronTest(t *testing.T) *cronTest {
	t.Helper()
	fake := newFakeRuntime()
	tasks, _, _ := newTestTasks(t, fake)
	tasks.FenceGrace = 50 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	c := &cronTest{t: t, fake: fake, tasks: tasks, lease: &fakeLease{denied: map[string]string{}}, ctx: ctx,
		cancel: cancel, now: cronStart, boot: cronStart.Add(-time.Hour)}
	directory := t.TempDir()
	// Registered after TempDir, so it runs first: the tasks stop writing before their directories go.
	t.Cleanup(func() {
		c.cancel()
		c.tasks.Wait()
	})
	c.cron = c.newCron(directory)
	c.setJobs(testCronJob("backup", "*/15 * * * *"))
	return c
}

func (c *cronTest) newCron(directory string) *Cron {
	cron := &Cron{Tasks: c.tasks, Lease: c.lease, Directory: directory,
		Jobs: func() ([]v1.CronJob, []v1.OwnershipEpoch, bool) {
			c.mu.Lock()
			defer c.mu.Unlock()
			return c.jobs, c.owned, true
		},
		Now:  func() time.Time { c.mu.Lock(); defer c.mu.Unlock(); return c.now },
		Boot: func() time.Duration { c.mu.Lock(); defer c.mu.Unlock(); return c.now.Sub(c.boot) },
		NewID: func() string {
			c.mu.Lock()
			defer c.mu.Unlock()
			c.nextID++
			return fmt.Sprintf("run-%d", c.nextID)
		}}
	c.tasks.Admit = cron.Admit
	return cron
}

func testCronJob(id, schedule string) v1.CronJob {
	task := testTask("unused", 600)
	return v1.CronJob{ID: id, App: task.App, Environment: task.Environment, Priority: task.Priority,
		Schedule: schedule, Command: "migrate", Spec: task.Spec, TimeoutSeconds: 600,
		Since: cronStart}
}

func (c *cronTest) setJobs(jobs ...v1.CronJob) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.jobs = jobs
	c.owned = nil
	for _, job := range jobs {
		c.owned = append(c.owned, v1.OwnershipEpoch{Workload: CronWorkload(job.ID), Epoch: 2})
	}
}

// restart stops the Agent, which leaves its tasks' containers running, and starts another on the same state.
func (c *cronTest) restart() {
	c.t.Helper()
	c.cancel()
	c.tasks.Wait()
	c.ctx, c.cancel = context.WithCancel(context.Background())
	c.tasks = &Tasks{Reconciler: c.tasks.Reconciler, FenceGrace: c.tasks.FenceGrace}
	restarted := c.newCron(c.cron.Directory)
	if err := restarted.Load(); err != nil {
		c.t.Fatal(err)
	}
	restarted.Resume(c.ctx)
	c.cron = restarted
}

// at moves the wall clock to the offset from 10:00 and ticks.
func (c *cronTest) at(offset time.Duration) {
	c.mu.Lock()
	c.now = time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC).Add(offset)
	c.mu.Unlock()
	c.cron.Tick(c.ctx)
}

func (c *cronTest) runs() []v1.CronRun { return c.cron.Pending() }

func (c *cronTest) running(id string) {
	c.t.Helper()
	eventually(c.t, id+" runs", func() bool {
		container, ok := c.fake.container(id)
		return ok && container.task == TaskRunning
	})
}

func (c *cronTest) ended(id string) v1.CronRun {
	c.t.Helper()
	var found v1.CronRun
	eventually(c.t, id+" ends", func() bool {
		for _, run := range c.runs() {
			if run.ID == id && run.State != v1.CronRunRunning {
				found = run
				return true
			}
		}
		return false
	})
	return found
}

func states(runs []v1.CronRun) string {
	parts := make([]string, 0, len(runs))
	for _, run := range runs {
		parts = append(parts, fmt.Sprintf("%s@%s:%s", run.ID, run.DueAt.Format("15:04"), run.State))
	}
	return strings.Join(parts, " ")
}

func TestACronJobFiresOnTimeOnceAndItsRunEnds(t *testing.T) {
	c := newCronTest(t)
	c.at(-time.Second)
	if c.fake.count("start run-1") != 0 || len(c.runs()) != 0 {
		t.Fatalf("fired early: %v %s", c.fake.called(), states(c.runs()))
	}
	c.at(0)
	c.running("run-1")
	c.addressed("run-1")
	container, _ := c.fake.container("run-1")
	if container.labels[LabelCronJob] != "backup" || container.labels[LabelTask] != "run-1" {
		t.Fatalf("labels %v", container.labels)
	}
	c.at(time.Second)
	c.at(30 * time.Second)
	if c.fake.count("start run-1") != 1 || c.nextID != 1 {
		t.Fatalf("fired again: %v", c.fake.called())
	}
	runs := c.runs()
	if len(runs) != 1 || runs[0].State != v1.CronRunRunning || runs[0].Epoch != 2 || runs[0].Command != "migrate" ||
		runs[0].Job != "backup" || !runs[0].DueAt.Equal(time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)) {
		t.Fatalf("%+v", runs)
	}
	c.cron.Recorded(runs)
	if len(c.runs()) != 0 {
		t.Fatal("a Run the control plane took was sent again")
	}
	c.fake.exitTask("run-1", 0, false)
	run := c.ended("run-1")
	if run.State != v1.CronRunSucceeded || run.ExitCode == nil || *run.ExitCode != 0 || run.FinishedAt == nil {
		t.Fatalf("%+v", run)
	}
	c.cron.Recorded([]v1.CronRun{run})
	if len(c.runs()) != 0 || len(c.cron.state.Runs) != 0 {
		t.Fatalf("an ended Run was kept: %+v", c.cron.state.Runs)
	}
}

func TestACronRunNeverOverlapsTheRunBeforeItNorARunNow(t *testing.T) {
	c := newCronTest(t)
	c.at(0)
	c.running("run-1")
	// A Run now while the scheduled one goes on is refused.
	now := testTask("t-now", 60)
	now.CronJob = new("backup")
	if outcome := startTask(t, c.ctx, c.tasks, taskWork, now); outcome.State != v1.ResultFailed ||
		!strings.Contains(outcome.Error, "still running") {
		t.Fatalf("%+v", outcome)
	}
	// The next due time while it still runs is skipped.
	c.at(15 * time.Minute)
	runs := c.runs()
	if len(runs) != 2 || runs[1].State != v1.CronRunSkipped || *runs[1].Error != "the previous run was still running" ||
		runs[1].Skipped != 1 || c.fake.count("start run-3") != 0 {
		t.Fatalf("%s %v", states(runs), c.fake.called())
	}
	c.fake.exitTask("run-1", 0, false)
	c.ended("run-1")
	// A Run now that goes on holds the schedule back as well.
	if outcome := startTask(t, c.ctx, c.tasks, taskWork, now); outcome.State != v1.ResultRunning {
		t.Fatalf("%+v", outcome)
	}
	c.running("t-now")
	c.at(30 * time.Minute)
	if last := c.runs()[len(c.runs())-1]; last.State != v1.CronRunSkipped || c.fake.count("start run-4") != 0 {
		t.Fatalf("%s", states(c.runs()))
	}
}

func TestDueTimesMoreThanFiveMinutesLateAreSkippedAsOneRecord(t *testing.T) {
	c := newCronTest(t)
	c.at(-time.Second)
	// The Agent was away: 10:00 to 10:45 passed more than 5 minutes ago, 11:00 is 3 minutes late.
	c.at(63 * time.Minute)
	runs := c.runs()
	if len(runs) != 2 || runs[0].State != v1.CronRunSkipped || runs[0].Skipped != 4 ||
		runs[0].DueAt.Format("15:04") != "10:00" || !strings.Contains(*runs[0].Error, "more than 5 minutes late") ||
		runs[1].State != v1.CronRunRunning || runs[1].DueAt.Format("15:04") != "11:00" {
		t.Fatalf("%s", states(runs))
	}
}

func TestOnlyDueTimesAfterSinceAreThisServers(t *testing.T) {
	c := newCronTest(t)
	job := testCronJob("backup", "*/15 * * * *")
	// The job came to this Server at 10:00:30: 10:00 was its previous Server's.
	job.Since = time.Date(2026, 12, 4, 10, 0, 30, 0, time.UTC)
	c.setJobs(job)
	c.at(time.Minute)
	if len(c.runs()) != 0 {
		t.Fatalf("%s", states(c.runs()))
	}
	c.at(15 * time.Minute)
	if runs := c.runs(); len(runs) != 1 || runs[0].DueAt.Format("15:04") != "10:15" {
		t.Fatalf("%s", states(runs))
	}
}

func TestARunWaitsForAFreshRoundTripAndIsSkippedWithoutOne(t *testing.T) {
	c := newCronTest(t)
	c.lease.set(func(l *fakeLease) { l.members = true })
	c.at(0)
	c.at(5 * time.Second)
	if len(c.runs()) != 0 || c.fake.count("start run-1") != 0 {
		t.Fatalf("fired without a round trip: %s", states(c.runs()))
	}
	// The due time is asked on the boot clock.
	if asked := c.lease.asked[0]; asked != time.Hour+30*time.Second {
		t.Fatalf("asked for %s", asked)
	}
	c.lease.set(func(l *fakeLease) { l.fresh = true })
	c.at(8 * time.Second)
	c.running("run-1")
	c.fake.exitTask("run-1", 0, false)
	c.ended("run-1")
	// No round trip within P of 10:15: skipped.
	c.lease.set(func(l *fakeLease) { l.fresh = false })
	c.at(15 * time.Minute)
	c.at(15*time.Minute + ProbeEvery + time.Second)
	last := c.runs()[len(c.runs())-1]
	if last.State != v1.CronRunSkipped || !strings.Contains(*last.Error, "takeover set") {
		t.Fatalf("%s", states(c.runs()))
	}
}

func TestAOneServerComputeFiresWithoutTheControlPlane(t *testing.T) {
	c := newCronTest(t)
	// An empty takeover set: MayFire needs no round trip, and nothing renews the lease for an hour.
	for minute := time.Duration(0); minute <= 60; minute += 15 {
		c.at(minute * time.Minute)
		id := fmt.Sprintf("run-%d", c.nextID)
		c.running(id)
		c.fake.exitTask(id, 0, false)
		c.ended(id)
	}
	runs := c.runs()
	if len(runs) != 5 {
		t.Fatalf("%s", states(runs))
	}
	for _, run := range runs {
		if run.State != v1.CronRunSucceeded {
			t.Fatalf("%s", states(runs))
		}
	}
}

func TestAFencedJobStopsItsRunWithinGAndFiresNothing(t *testing.T) {
	c := newCronTest(t)
	c.fake.ignore[syscall.SIGTERM] = true
	job := testCronJob("backup", "*/15 * * * *")
	job.Spec.GracePeriodSeconds = 600
	c.setJobs(job)
	c.at(0)
	c.running("run-1")
	c.lease.set(func(l *fakeLease) {
		l.denied = map[string]string{"cron:backup": "the lease expired and no member answered"}
	})
	started := time.Now()
	c.at(time.Second)
	run := c.ended("run-1")
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("the fenced Run took %s to end", elapsed)
	}
	if run.State != v1.CronRunFailed || !run.Fenced || !strings.Contains(*run.Error, "the lease expired") ||
		c.fake.count("signal run-1 SIGTERM") != 1 || c.fake.count("signal run-1 SIGKILL") != 1 {
		t.Fatalf("%+v %v", run, c.fake.called())
	}
	// The next due time waits up to P for the fence to lift, then is skipped.
	c.at(15 * time.Minute)
	c.at(15*time.Minute + ProbeEvery + time.Second)
	last := c.runs()[len(c.runs())-1]
	if last.State != v1.CronRunSkipped || !strings.Contains(*last.Error, "may not run it now") ||
		c.fake.count("start run-3") != 0 {
		t.Fatalf("%s", states(c.runs()))
	}
	// A Run now of a fenced job is refused too.
	now := testTask("t-now", 60)
	now.CronJob = new("backup")
	if outcome := startTask(t, c.ctx, c.tasks, taskWork, now); outcome.State != v1.ResultFailed {
		t.Fatalf("%+v", outcome)
	}
}

func TestACancelledRunEndsCancelledAndTheNextDueTimeFires(t *testing.T) {
	c := newCronTest(t)
	c.fake.ignore[syscall.SIGTERM] = true
	c.at(0)
	c.running("run-1")
	// The Agent started since the Run did takes the cancel as well.
	c.restart()
	if outcome := c.tasks.Cancel(c.ctx, v1.Work{}, &v1.TaskCancel{ID: "run-1"}); outcome.State != v1.ResultSucceeded {
		t.Fatalf("%+v", outcome)
	}
	run := c.ended("run-1")
	if run.State != v1.CronRunFailed || !run.Cancelled || run.Fenced || c.fake.count("signal run-1 SIGTERM") != 1 ||
		c.fake.count("signal run-1 SIGKILL") != 1 {
		t.Fatalf("%+v %v", run, c.fake.called())
	}
	c.at(15 * time.Minute)
	c.running("run-2")
	if last := c.runs()[len(c.runs())-1]; last.ID != "run-2" || last.State != v1.CronRunRunning {
		t.Fatalf("%s", states(c.runs()))
	}
}

func TestADocumentWithoutTheJobIsAcknowledgedOnlyOnceItsRunEnded(t *testing.T) {
	c := newCronTest(t)
	c.at(0)
	c.running("run-1")
	c.setJobs()
	c.cron.Released(c.ctx, v1.WorkloadsDesired{Ownership: []v1.OwnershipEpoch{}})
	if _, ok := c.fake.container("run-1"); ok {
		t.Fatal("the Run outlived the document that moved its job away")
	}
	run := c.ended("run-1")
	if !run.Fenced || !strings.Contains(*run.Error, "moved to another Server") {
		t.Fatalf("%+v", run)
	}
	c.at(15 * time.Minute)
	if c.fake.count("start run-3") != 0 || len(c.cron.state.Due) != 0 {
		t.Fatalf("a job moved away fired: %v %v", c.fake.called(), c.cron.state.Due)
	}
}

func TestARestartedAgentNeitherRepeatsNorLosesARun(t *testing.T) {
	c := newCronTest(t)
	c.at(0)
	c.running("run-1")
	// The Agent restarts: the Run's container goes on, and 10:00 is not fired again.
	c.restart()
	c.at(time.Minute)
	if c.fake.count("start run-1") != 1 || c.nextID != 1 {
		t.Fatalf("fired again after the restart: %v", c.fake.called())
	}
	c.fake.exitTask("run-1", 3, false)
	if run := c.ended("run-1"); run.State != v1.CronRunFailed || *run.ExitCode != 3 {
		t.Fatalf("%+v", run)
	}

	// A Run whose container is gone after a restart is reported lost.
	c.at(15 * time.Minute)
	c.running("run-2")
	c.cancel()
	if err := c.fake.Remove(context.Background(), "run-2"); err != nil {
		t.Fatal(err)
	}
	c.restart()
	run := c.ended("run-2")
	if !run.Lost || run.State != v1.CronRunFailed || *run.Error != lostError {
		t.Fatalf("%+v", run)
	}
}

// A Run that could start without a record of it would start again after a restart.
func TestARunThatCannotBeKeptOnDiskWaits(t *testing.T) {
	c := newCronTest(t)
	directory := c.cron.Directory
	// A directory under a file cannot be written to, as a full disk cannot.
	blocked := filepath.Join(t.TempDir(), "blocked")
	if err := os.WriteFile(blocked, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	c.cron.Directory = filepath.Join(blocked, "cron")
	c.at(0)
	if calls := c.fake.called(); len(calls) != 0 || len(c.runs()) != 0 {
		t.Fatalf("a Run nobody could remember started: %v %+v", calls, c.runs())
	}
	c.cron.Directory = directory
	c.at(2 * time.Second)
	c.running("run-2")
	if run := c.runs()[0]; !run.DueAt.Equal(cronStart.Add(30 * time.Second)) {
		t.Fatalf("%+v", run)
	}
}

// A Run whose task is gone but whose container is left, as after `ctr tasks delete` or a crash between the two, is
// reported lost, and its container goes with it: nothing else would ever remove it.
func TestALostRunsLeftContainerIsRemoved(t *testing.T) {
	c := newCronTest(t)
	c.at(0)
	c.running("run-1")
	c.cancel()
	c.fake.mu.Lock()
	c.fake.containers["run-1"].task = TaskNone
	c.fake.mu.Unlock()
	c.restart()
	if run := c.ended("run-1"); !run.Lost {
		t.Fatalf("%+v", run)
	}
	if _, ok := c.fake.container("run-1"); ok {
		t.Fatal("the lost Run's container was left behind")
	}
}

func TestAPausedJobPilesUpNoSkippedRuns(t *testing.T) {
	c := newCronTest(t)
	c.at(-time.Second)
	// The App stops: the job leaves the document but stays this Server's.
	c.mu.Lock()
	c.jobs = nil
	c.mu.Unlock()
	c.at(2 * time.Hour)
	c.setJobs(testCronJob("backup", "*/15 * * * *"))
	c.at(2*time.Hour + time.Minute)
	if len(c.runs()) != 0 {
		t.Fatalf("%s", states(c.runs()))
	}
	c.at(2*time.Hour + 15*time.Minute)
	if runs := c.runs(); len(runs) != 1 || runs[0].State != v1.CronRunRunning {
		t.Fatalf("%s", states(runs))
	}
}

func TestADocumentRefusesACronJobItDoesNotOwnOrCannotRun(t *testing.T) {
	job := testCronJob("backup", "*/15 * * * *")
	owned := []v1.OwnershipEpoch{{Workload: "cron:backup", Epoch: 1}}
	if err := Validate(v1.WorkloadsDesired{CronJobs: []v1.CronJob{job}, Ownership: owned}); err != nil {
		t.Fatal(err)
	}
	bad := job
	bad.Schedule = "* * * *"
	empty := job
	empty.Command = " "
	for name, document := range map[string]v1.WorkloadsDesired{
		"not owned": {CronJobs: []v1.CronJob{job}},
		"twice":     {CronJobs: []v1.CronJob{job, job}, Ownership: owned},
		"schedule":  {CronJobs: []v1.CronJob{bad}, Ownership: owned},
		"command":   {CronJobs: []v1.CronJob{empty}, Ownership: owned},
	} {
		if err := Validate(document); err == nil {
			t.Errorf("%s: taken", name)
		}
	}
}

// addressed waits until the Run id carries its container's address, sent or not, and answers it.
func (c *cronTest) addressed(id string) string {
	c.t.Helper()
	var address string
	eventually(c.t, id+" has its address", func() bool {
		c.cron.mu.Lock()
		defer c.cron.mu.Unlock()
		if run := c.cron.state.Runs[id].Run; run.Address != nil {
			address = *run.Address
			return true
		}
		return false
	})
	return address
}

func TestAHeartbeatCarriesTheRunsUntilTheControlPlaneTookThem(t *testing.T) {
	c := newCronTest(t)
	c.at(0)
	c.running("run-1")
	c.addressed("run-1")
	journal := openJournal(t, t.TempDir(), nil)
	recorder := &Recorder{Journal: journal, Observe: func() v1.RuntimeContainers { return v1.RuntimeContainers{} }}
	var carried [][]v1.CronRun
	refuse := true
	reporter := &Reporter{Journal: journal, Recorder: recorder, Runs: c.cron,
		Post: func(_ context.Context, body []byte) ([]byte, error) {
			var report v1.RuntimeReport
			if err := v1.Decode(body, &report); err != nil {
				return nil, err
			}
			if report.Kind == v1.RuntimeReportHeartbeat {
				carried = append(carried, report.CronRuns)
				if refuse {
					return nil, context.DeadlineExceeded
				}
			} else if len(report.CronRuns) != 0 {
				t.Errorf("a %s report carried Runs", report.Kind)
			}
			return v1.Encode(v1.RuntimeRecorded{Sequence: report.Sequence})
		}}
	// A heartbeat that was not taken leaves the Run to the next one.
	if err := reporter.Round(context.Background(), true); err == nil {
		t.Fatal("the refused heartbeat was taken")
	}
	refuse = false
	for range 2 {
		if err := reporter.Round(context.Background(), true); err != nil {
			t.Fatal(err)
		}
	}
	if len(carried) != 3 || len(carried[0]) != 1 || len(carried[1]) != 1 || len(carried[2]) != 0 ||
		carried[1][0].State != v1.CronRunRunning {
		t.Fatalf("%+v", carried)
	}
	c.fake.exitTask("run-1", 0, false)
	c.ended("run-1")
	if err := reporter.Round(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	if last := carried[len(carried)-1]; len(last) != 1 || last[0].State != v1.CronRunSucceeded ||
		len(c.cron.state.Runs) != 0 {
		t.Fatalf("%+v %+v", last, c.cron.state.Runs)
	}
}

func TestAStartedRunsAddressGoesOutWithAHeartbeatAtOnce(t *testing.T) {
	c := newCronTest(t)
	journal := openJournal(t, t.TempDir(), nil)
	recorder := &Recorder{Journal: journal, Observe: func() v1.RuntimeContainers { return v1.RuntimeContainers{} }}
	var mu sync.Mutex
	var carried [][]v1.CronRun
	reporter := &Reporter{Journal: journal, Recorder: recorder, Runs: c.cron, Every: time.Hour,
		Post: func(_ context.Context, body []byte) ([]byte, error) {
			var report v1.RuntimeReport
			if err := v1.Decode(body, &report); err != nil {
				return nil, err
			}
			if report.Kind == v1.RuntimeReportHeartbeat {
				mu.Lock()
				carried = append(carried, report.CronRuns)
				mu.Unlock()
			}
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
	eventually(t, "the first heartbeat", func() bool { mu.Lock(); defer mu.Unlock(); return len(carried) == 1 })
	c.at(0)
	c.running("run-1")
	container, _ := c.fake.container("run-1")
	if address := c.addressed("run-1"); address == "" || address != container.labels[LabelAddress] {
		t.Fatalf("the Run carries %q, its container has %q", address, container.labels[LabelAddress])
	}
	// The heartbeat period is an hour: only the started Run asks for this one, and the ended Run for the next.
	carries := func(what string, match func(v1.CronRun) bool) {
		t.Helper()
		eventually(t, "a heartbeat with "+what, func() bool {
			mu.Lock()
			defer mu.Unlock()
			for _, runs := range carried[1:] {
				for _, run := range runs {
					if run.ID == "run-1" && match(run) {
						return true
					}
				}
			}
			return false
		})
	}
	carries("the Run's address", func(run v1.CronRun) bool {
		return run.Address != nil && *run.Address == container.labels[LabelAddress]
	})
	c.fake.exitTask("run-1", 0, false)
	carries("the Run's end", func(run v1.CronRun) bool { return run.State == v1.CronRunSucceeded })
}

func TestAHeartbeatThatWasNotTakenIsSentAgainWithTheRetry(t *testing.T) {
	c := newCronTest(t)
	journal := openJournal(t, t.TempDir(), nil)
	recorder := &Recorder{Journal: journal, Observe: func() v1.RuntimeContainers { return v1.RuntimeContainers{} }}
	var mu sync.Mutex
	var carried [][]v1.CronRun
	refused := false
	reporter := &Reporter{Journal: journal, Recorder: recorder, Runs: c.cron, Every: time.Hour,
		Retry: 50 * time.Millisecond,
		Post: func(_ context.Context, body []byte) ([]byte, error) {
			var report v1.RuntimeReport
			if err := v1.Decode(body, &report); err != nil {
				return nil, err
			}
			mu.Lock()
			defer mu.Unlock()
			if report.Kind != v1.RuntimeReportHeartbeat {
				return v1.Encode(v1.RuntimeRecorded{Sequence: report.Sequence})
			}
			carried = append(carried, report.CronRuns)
			// The heartbeat the started Run asked for is lost once.
			if len(report.CronRuns) == 1 && report.CronRuns[0].Address != nil && !refused {
				refused = true
				return nil, context.DeadlineExceeded
			}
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
	eventually(t, "the first heartbeat", func() bool { mu.Lock(); defer mu.Unlock(); return len(carried) == 1 })
	c.at(0)
	c.running("run-1")
	eventually(t, "the heartbeat sent again after the refused one", func() bool {
		mu.Lock()
		defer mu.Unlock()
		if !refused {
			return false
		}
		last := carried[len(carried)-1]
		return len(carried) >= 3 && len(last) == 1 && last[0].Address != nil
	})
	eventually(t, "the Run recorded", func() bool { return len(c.runs()) == 0 })
}

func TestARestartedAgentSendsTheAddressItHadNotKept(t *testing.T) {
	c := newCronTest(t)
	c.at(0)
	c.running("run-1")
	address := c.addressed("run-1")
	// The previous Agent stopped before it kept the address.
	c.cron.mu.Lock()
	record := c.cron.state.Runs["run-1"]
	record.Run.Address = nil
	c.cron.state.Runs["run-1"] = cronRecord{Run: record.Run, Recorded: true}
	c.cron.keep()
	c.cron.mu.Unlock()
	c.restart()
	if adopted := c.addressed("run-1"); adopted != address {
		t.Fatalf("the adopted Run carries %q, not %q", adopted, address)
	}
	if runs := c.runs(); len(runs) != 1 || runs[0].Address == nil || *runs[0].Address != address {
		t.Fatalf("the adopted Run's address is not sent: %+v", runs)
	}
}

func TestAnAgentReadsTheCronStateOfTheAgentBeforeIt(t *testing.T) {
	c := newCronTest(t)
	c.at(0)
	c.running("run-1")
	address := c.addressed("run-1")
	c.cancel()
	c.tasks.Wait()
	// The Agent before it kept its Runs without their addresses.
	path := c.cron.path()
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var kept map[string]any
	if err := json.Unmarshal(body, &kept); err != nil {
		t.Fatal(err)
	}
	for _, record := range kept["runs"].(map[string]any) {
		delete(record.(map[string]any)["run"].(map[string]any), "address")
	}
	if body, err = json.Marshal(kept); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, body, 0o600); err != nil {
		t.Fatal(err)
	}
	c.restart()
	if !c.cron.from.IsZero() {
		t.Fatal("the state of the Agent before it was taken for damaged")
	}
	if adopted := c.addressed("run-1"); adopted != address {
		t.Fatalf("the adopted Run carries %q, not %q", adopted, address)
	}
	if runs := c.runs(); len(runs) != 1 || runs[0].Address == nil || *runs[0].Address != address {
		t.Fatalf("the adopted Run's address is not sent: %+v", runs)
	}
}

func TestARunTheControlPlaneTookWithItsAddressIsNotSentAgain(t *testing.T) {
	c := newCronTest(t)
	c.at(0)
	c.running("run-1")
	address := c.addressed("run-1")
	c.cron.Recorded(c.runs())
	c.cron.startedAt("run-1", address)
	if runs := c.runs(); len(runs) != 0 {
		t.Fatalf("sent again: %s", states(runs))
	}
}

func TestAnEndedRunKeepsTheAddressItRanAt(t *testing.T) {
	c := newCronTest(t)
	c.at(0)
	c.running("run-1")
	c.addressed("run-1")
	c.fake.exitTask("run-1", 0, false)
	run := c.ended("run-1")
	c.cron.startedAt("run-1", "10.42.0.99")
	if again := c.ended("run-1"); again.State != v1.CronRunSucceeded || again.Address == nil ||
		*again.Address != *run.Address {
		t.Fatalf("%+v", again)
	}
}

// heartbeats is a Reporter's Post that answers each heartbeat with a renewal of the cron test's jobs, refusing those
// refuse says, and counts them with the moment each came.
type heartbeats struct {
	mu     sync.Mutex
	at     []time.Time
	refuse func(n int) bool
	owned  func() []v1.OwnershipEpoch
}

func (h *heartbeats) post(_ context.Context, body []byte) ([]byte, error) {
	var report v1.RuntimeReport
	if err := v1.Decode(body, &report); err != nil {
		return nil, err
	}
	answer := v1.RuntimeRecorded{Sequence: report.Sequence}
	if report.Kind == v1.RuntimeReportHeartbeat {
		h.mu.Lock()
		h.at = append(h.at, time.Now())
		refused := h.refuse != nil && h.refuse(len(h.at))
		h.mu.Unlock()
		if refused {
			return nil, context.DeadlineExceeded
		}
		answer.Lease = &v1.LeaseAnswer{Revision: new("r1"), Epochs: h.owned()}
	}
	return v1.Encode(answer)
}

func (h *heartbeats) count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.at)
}

// withLease gives the cron test a real Lease on its boot clock, on a two-Server Compute whose other Server is down, and
// a Reporter heartbeating every hour from now on, so the fixed phase never lands within P after a due time.
func (c *cronTest) withLease(posts *heartbeats, retry time.Duration) *Lease {
	c.t.Helper()
	owned := func() []v1.OwnershipEpoch { c.mu.Lock(); defer c.mu.Unlock(); return slices.Clone(c.owned) }
	lease := &Lease{Self: "a", Clock: c.cron.Boot, Boot: "boot-1", Directory: c.t.TempDir(),
		Owned: func() (*string, []v1.OwnershipEpoch) { return new("r1"), owned() },
		Net: func() ([]v1.LeaseMember, []v1.MovedWorkload, bool) {
			return []v1.LeaseMember{{Server: "a", Address: "10.192.37.1"}, {Server: "b", Address: "10.192.37.2"}}, nil, true
		}}
	if err := lease.Load(); err != nil {
		c.t.Fatal(err)
	}
	c.cron.Lease = lease
	posts.owned = owned
	journal := openJournal(c.t, c.t.TempDir(), nil)
	recorder := &Recorder{Journal: journal, Observe: func() v1.RuntimeContainers { return v1.RuntimeContainers{} }}
	reporter := &Reporter{Journal: journal, Recorder: recorder, Lease: lease, Post: posts.post, Every: time.Hour,
		Retry: retry}
	ctx, cancel := context.WithCancel(context.Background())
	welcomed := make(chan struct{})
	close(welcomed)
	done := make(chan struct{})
	go func() {
		defer close(done)
		reporter.Run(ctx, welcomed)
	}()
	c.t.Cleanup(func() {
		cancel()
		<-done
	})
	return lease
}

func TestWithItsOnlyPeerDownAJobFiresOnTheHeartbeatItAsksFor(t *testing.T) {
	// The other Server is down, so only a heartbeat's answer is a round trip, and the heartbeats' phase
	// never lands within P after 10:00. The run asks for a heartbeat when it falls due and fires on its answer.
	c := newCronTest(t)
	posts := &heartbeats{}
	c.withLease(posts, time.Second)
	eventually(t, "the first heartbeat", func() bool { return posts.count() == 1 })
	// Ticks until the first heartbeat's renewal is applied and the due run, no longer fenced, asks for one.
	eventually(t, "the heartbeat the due run asked for", func() bool {
		c.at(0)
		return posts.count() >= 2
	})
	c.firesOnItsAnswer()
	if runs := c.runs(); len(runs) != 1 || runs[0].State != v1.CronRunRunning {
		t.Fatalf("%s", states(runs))
	}
}

func TestAHeartbeatAskedForAfterAFailedReportWaitsForTheRetry(t *testing.T) {
	c := newCronTest(t)
	const retry = 300 * time.Millisecond
	posts := &heartbeats{refuse: func(n int) bool { return n == 2 }}
	c.withLease(posts, retry)
	eventually(t, "the first heartbeat", func() bool { return posts.count() == 1 })
	// Ticks until the first heartbeat's renewal is applied and the due run, no longer fenced, asks for one.
	eventually(t, "the heartbeat the due run asked for, refused", func() bool {
		c.at(0)
		return posts.count() >= 2
	})
	// The run asks again at once; the Reporter sends nothing before its retry.
	c.at(100 * time.Millisecond)
	// The refused heartbeat goes again with the retry; the run's ask may bring one more right after it.
	eventually(t, "the heartbeat after the retry", func() bool { return posts.count() >= 3 })
	posts.mu.Lock()
	gap := posts.at[2].Sub(posts.at[1])
	posts.mu.Unlock()
	if gap < retry {
		t.Fatalf("the heartbeat came %s after the refused one, before the %s retry", gap, retry)
	}
	c.firesOnItsAnswer()
}

// firesOnItsAnswer ticks a second after 10:00 until the answer to the heartbeat asked for is taken and run-1 starts.
func (c *cronTest) firesOnItsAnswer() {
	c.t.Helper()
	eventually(c.t, "run-1 starts", func() bool {
		c.at(time.Second)
		return c.fake.count("start run-1") > 0
	})
	c.running("run-1")
}
