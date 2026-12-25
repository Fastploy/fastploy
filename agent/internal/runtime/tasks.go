package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"
	"syscall"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// The labels a task's container carries besides LabelApp and LabelEnvironment. A task's container carries no
// LabelReplica, so the reconciler never takes it for a Replica's.
const (
	// LabelTask is the task's ID.
	LabelTask = "fastploy.com/task"
	// LabelRole is the container's role in the Traffic rules: a Replica's (v1.RoleApp, v1.RolePooler) or a task's
	// (v1.RoleTask). A container without one is an App's own Replica.
	LabelRole = "fastploy.com/role"
	// LabelWork is the task.run item the task runs for.
	LabelWork = "fastploy.com/work"
	// LabelDeadline is when the task is stopped (RFC 3339), so an Agent that adopts it keeps its timeout.
	LabelDeadline = "fastploy.com/deadline"
	// LabelCronJob is the Cron job a task runs, for a scheduled Run and a Run now.
	LabelCronJob = "fastploy.com/cron-job"
	// LabelSidecar is the task a sidecar's container runs beside; a sidecar carries no LabelTask.
	LabelSidecar = "fastploy.com/sidecar"
)

const (
	// maxTaskSeconds bounds a task's timeout: a day.
	maxTaskSeconds = 24 * 60 * 60
	// maxSidecars bounds a task's sidecars.
	maxSidecars = 4
	// taskOutputBytes is the end of a task's log its result carries, as the work runner keeps of an output.
	taskOutputBytes = 16 << 10
	// taskLogsKept is how long a finished task's logs stay readable.
	taskLogsKept = 24 * time.Hour
	// taskMeta is the file beside a task's log that says whose it is and when it ended; it holds no secret.
	taskMeta   = "task.json"
	pruneEvery = 10 * time.Minute
	// admittedWithin bounds a task's wait for the other Servers to let it in (Admitted). They usually do within a
	// second; a slow control plane took 9, and one that is away must not keep a Cron job from running.
	admittedWithin = 15 * time.Second
	// lostError is why a task whose process went unseen failed: whether it finished its work is unknown.
	lostError = "The Server restarted or lost it before Fastploy saw how it ended. " +
		"It may have done part of its work, so Fastploy does not run it again by itself."
	// awayError is why a task that never started fails when its Agent comes back too late for it.
	awayError = "The Server was away until after the time it had to start by, so it did not run."
)

// TaskItems is the work runner's side of a task an item carries (work.Runner).
type TaskItems interface {
	// Launching journals that the task's container is about to start, after which no Agent starts it again.
	Launching(workID string) error
	// Progress sends the task's data while it runs.
	Progress(workID string, data any) error
	// Ending journals how the task ended before its container is removed, and Finish ends the item and sends it after.
	Ending(workID string, outcome work.Outcome) error
	Finish(workID string, outcome work.Outcome) error
}

// Tasks runs task.run's one-shot containers with the reconciler's runtime, logs, sealed bundles and tmpfs. Its executor
// hands each item over to a goroutine of its own, so a long task never holds up the Agent's other work, and finishes it
// once the container ended. A task's container outlives the Agent as a Replica's does: Resume adopts it. A task that may
// have started never starts again: that it is about to start is on disk before it does, how it ended before anything it
// left is removed, and one whose process went unseen, as when its Server restarted, ends lost.
// The scheduled Runs of Cron jobs are tasks no item carries (Start, Adopt): Cron hears how they end. At most one task
// of a Cron job runs at a time, its Runs and a Run now alike.
type Tasks struct {
	Reconciler *Reconciler
	// Items are the items the tasks run for.
	Items TaskItems
	// Admit refuses a Run now of a Cron job the Server may not run (Cron.Admit); nil admits every one.
	Admit func(job string) error
	// Admitted waits until the Compute's other Servers let the container at address in, or ctx ends
	// (netstack.Private.Admitted); nil waits for nothing.
	Admitted func(ctx context.Context, address string)
	// FenceGrace bounds a fenced task's stop signal before SIGKILL; the lease's G (FenceGrace) when zero.
	FenceGrace time.Duration

	mu    sync.Mutex
	tasks map[string]*task
	// goroutines are the tasks' starts, watches and ends, which stop once the Agent's context ends.
	goroutines sync.WaitGroup
}

// Wait returns once every task goroutine stopped: after the Agent's context ended, a task's container runs on
// without them, and the Agent started next adopts it.
func (t *Tasks) Wait() { t.goroutines.Wait() }

// halt is why a task was stopped before its exit; haltNone when it exited on its own.
type halt int

const (
	haltNone halt = iota
	haltCancelled
	haltFenced
	haltTimedOut
)

// steps are who follows a task: its item (itemSteps), or Cron for a scheduled Run. Each is nil when nobody asks.
type steps struct {
	// launching keeps on disk that the task's container is about to start; it does not start when this fails.
	launching func() error
	// started hears the address of its container, before its process runs.
	started func(address string)
	// ending keeps on disk how it ended, before its container is removed; ended hears it once that is gone.
	ending func(work.Outcome) error
	ended  func(work.Outcome) error
}

// task is one task this Agent runs or ran.
type task struct {
	// workID is the task.run item it runs for, empty for a scheduled Run of a Cron job.
	workID string
	run    v1.TaskRun
	// job is the Cron job it runs, empty for any other task.
	job   string
	steps steps
	// agent ends when the Agent stops, which leaves the container running; ctx also ends with a cancel or a fence,
	// which closes halt first.
	agent      context.Context
	ctx        context.Context
	stop       context.CancelFunc
	halt       chan struct{}
	halted     halt
	haltReason string
	address    string
	done       chan struct{}
	finished   time.Time
}

type taskMetaFile struct {
	App         string     `json:"app"`
	Environment string     `json:"environment"`
	FinishedAt  *time.Time `json:"finishedAt"`
}

func (t *Tasks) now() time.Time {
	if t.Reconciler.Now != nil {
		return t.Reconciler.Now()
	}
	return time.Now()
}

// ValidateTask refuses a task the Agent cannot run as written: what a Replica's spec refuses, a priority other than
// PRODUCTION or PREVIEW, a role other than TASK or BACKUP, a check, or a timeout outside 1 second to a day. A task may
// bind volumes, or snapshots of them read-only, as a Volume Backup and a Volume restore do; its sidecars only volumes.
func ValidateTask(run v1.TaskRun) error {
	if !replicaID.MatchString(run.ID) {
		return fmt.Errorf("the task ID %q cannot name a container", run.ID)
	}
	if run.Priority != v1.PriorityProduction && run.Priority != v1.PriorityPreview {
		return fmt.Errorf("the priority %q is not a task's", run.Priority)
	}
	if run.Role != v1.RoleTask && run.Role != v1.RoleBackup {
		return fmt.Errorf("the role %q is not a task's", run.Role)
	}
	if err := validateReplica(v1.Replica{ID: run.ID, App: run.App, Environment: run.Environment, Role: v1.RoleApp,
		Priority: run.Priority, State: v1.ReplicaRun, Spec: run.Spec}); err != nil {
		return err
	}
	if run.Spec.Startup != nil || run.Spec.Readiness != nil {
		return errors.New("a task has no startup or readiness check")
	}
	if run.TimeoutSeconds < 1 || run.TimeoutSeconds > maxTaskSeconds {
		return fmt.Errorf("the timeout %d is not 1 to %d seconds", run.TimeoutSeconds, maxTaskSeconds)
	}
	return validateSidecars(run)
}

// sidecarName is a sidecar's name within its task, which names its container after the task's.
var sidecarName = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)

// validateSidecars refuses more than maxSidecars, a name that cannot name a container or that two share, and a
// sidecar spec with a check, a snapshot or a stop command.
func validateSidecars(run v1.TaskRun) error {
	if len(run.Sidecars) > maxSidecars {
		return fmt.Errorf("a task runs at most %d sidecars", maxSidecars)
	}
	seen := map[string]bool{}
	for _, sidecar := range run.Sidecars {
		if !sidecarName.MatchString(sidecar.Name) || seen[sidecar.Name] {
			return fmt.Errorf("the sidecar name %q is not a unique name of lowercase letters, digits and dashes",
				sidecar.Name)
		}
		seen[sidecar.Name] = true
		spec := sidecar.Spec
		snapshots := slices.ContainsFunc(spec.Volumes, func(mount v1.VolumeMount) bool { return mount.Snapshot != nil })
		if spec.Startup != nil || spec.Readiness != nil || snapshots || spec.PreStop != nil {
			return fmt.Errorf("the sidecar %s has a check, a snapshot or a stop command, which a sidecar has none of",
				sidecar.Name)
		}
		if err := validateReplica(v1.Replica{ID: sidecarID(run.ID, sidecar.Name), App: run.App,
			Environment: run.Environment, Role: v1.RoleApp, Priority: run.Priority, State: v1.ReplicaRun,
			Spec: spec}); err != nil {
			return fmt.Errorf("the sidecar %s: %w", sidecar.Name, err)
		}
	}
	return nil
}

// sidecarID is the container of a task's sidecar.
func sidecarID(task, name string) string { return task + "-" + name }

// Run is the task.run executor: it checks the task, holds its sealed bundle from pruning, and starts it in the
// background, handing the item over. A Run now of a Cron job waits for no Run of it in progress, and needs Admit.
func (t *Tasks) Run(ctx context.Context, item v1.Work, payload any) work.Outcome {
	run := *payload.(*v1.TaskRun)
	if err := ValidateTask(run); err != nil {
		return work.Failed(err)
	}
	job := ""
	if run.CronJob != nil {
		job = *run.CronJob
		if t.Admit != nil {
			if err := t.Admit(job); err != nil {
				return work.Failed(err)
			}
		}
	}
	current, err := t.add(ctx, item.ID, run, job, t.itemSteps(item.ID))
	if err != nil {
		return work.Failed(err)
	}
	t.goroutines.Go(func() { t.start(current) })
	return work.Outcome{State: v1.ResultRunning}
}

// itemSteps journals a task's steps in its item. Its address goes out with a RUNNING result, so the control plane puts it
// in the Traffic rules.
func (t *Tasks) itemSteps(workID string) steps {
	return steps{
		launching: func() error { return t.Items.Launching(workID) },
		started: func(address string) {
			if err := t.Items.Progress(workID, v1.TaskResult{Address: optionalText(address)}); err != nil {
				slog.Warn("a task's address was not sent", "work", workID, "error", err)
			}
		},
		ending: func(outcome work.Outcome) error { return t.Items.Ending(workID, outcome) },
		ended: func(outcome work.Outcome) error {
			err := t.Items.Finish(workID, outcome)
			if errors.Is(err, work.ErrNotJournalled) {
				slog.Error("a task's item is gone from the journal", "work", workID)
				return nil
			}
			return err
		},
	}
}

// Start runs a task no item carries: a scheduled Run of the Cron job job, which follow hears the end of. It refuses
// while another task of the job runs.
func (t *Tasks) Start(ctx context.Context, run v1.TaskRun, job string, follow steps) error {
	if err := ValidateTask(run); err != nil {
		return err
	}
	current, err := t.add(ctx, "", run, job, follow)
	if err != nil {
		return err
	}
	t.goroutines.Go(func() { t.start(current) })
	return nil
}

// add registers a task, refusing a task ID another task runs, and a second task of one Cron job.
func (t *Tasks) add(parent context.Context, workID string, run v1.TaskRun, job string,
	follow steps) (*task, error) {
	// The reconciler's runtime mounts the image mounts and volumes a task's and its sidecars' specs name. Every way
	// in (add, Resume, Keep) readies it before reading the reconciler, so no read races its setup.
	t.Reconciler.init()
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.tasks == nil {
		t.tasks = map[string]*task{}
	}
	if existing, ok := t.tasks[run.ID]; ok && existing.finished.IsZero() {
		return nil, fmt.Errorf("the task %s already runs on this Server", run.ID)
	}
	if job != "" && t.runningLocked(job) {
		return nil, errCronRunning
	}
	ctx, stop := context.WithCancel(parent)
	current := &task{workID: workID, run: run, job: job, steps: follow, agent: parent, ctx: ctx, stop: stop,
		halt: make(chan struct{}), done: make(chan struct{})}
	t.tasks[run.ID] = current
	return current, nil
}

func (t *Tasks) runningLocked(job string) bool {
	for _, current := range t.tasks {
		if current.job == job && current.finished.IsZero() {
			return true
		}
	}
	return false
}

// Running says whether a task of the Cron job runs on this Server.
func (t *Tasks) Running(job string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.runningLocked(job)
}

// RunningJobs are the Cron jobs a task runs for on this Server.
func (t *Tasks) RunningJobs() []string {
	t.mu.Lock()
	defer t.mu.Unlock()
	var jobs []string
	for _, current := range t.tasks {
		if current.job != "" && current.finished.IsZero() && !slices.Contains(jobs, current.job) {
			jobs = append(jobs, current.job)
		}
	}
	return jobs
}

// Cancel is the task.cancel executor: it stops the task without waiting for it; an unknown or ended task is no error.
func (t *Tasks) Cancel(_ context.Context, _ v1.Work, payload any) work.Outcome {
	id := payload.(*v1.TaskCancel).ID
	t.mu.Lock()
	current, ok := t.tasks[id]
	running := ok && current.finished.IsZero()
	t.mu.Unlock()
	if !running {
		return work.Outcome{State: v1.ResultSucceeded, Output: fmt.Sprintf("The task %s does not run on this Server.", id)}
	}
	t.stopWith(current, haltCancelled, "")
	return work.Outcome{State: v1.ResultSucceeded, Output: fmt.Sprintf("The task %s is being stopped.", id)}
}

// Fence stops every task of the Cron job, saying why: its stop signal, at most the lease's grace G, then SIGKILL. It
// answers a channel for each, closed once it ended.
func (t *Tasks) Fence(job, reason string) []<-chan struct{} {
	t.mu.Lock()
	var fenced []*task
	for _, current := range t.tasks {
		if current.job == job && current.finished.IsZero() {
			fenced = append(fenced, current)
		}
	}
	t.mu.Unlock()
	done := make([]<-chan struct{}, 0, len(fenced))
	for _, current := range fenced {
		t.stopWith(current, haltFenced, reason)
		done = append(done, current.done)
	}
	return done
}

// stopWith halts a task once, for the first reason given.
func (t *Tasks) stopWith(current *task, why halt, reason string) {
	t.mu.Lock()
	first := current.halted == haltNone
	if first {
		current.halted, current.haltReason = why, reason
		close(current.halt)
	}
	t.mu.Unlock()
	if first {
		current.stop()
	}
}

// Sealed is the sealed bundles of the tasks that have not ended and of their sidecars, which a pruning of bundles
// keeps.
func (t *Tasks) Sealed() []string {
	t.mu.Lock()
	defer t.mu.Unlock()
	var hashes []string
	for _, current := range t.tasks {
		if !current.finished.IsZero() {
			continue
		}
		for _, hash := range taskBundles(current.run) {
			if !slices.Contains(hashes, hash) {
				hashes = append(hashes, hash)
			}
		}
	}
	return hashes
}

func taskBundles(run v1.TaskRun) []string {
	var hashes []string
	for _, spec := range append([]v1.RuntimeSpec{run.Spec}, sidecarSpecs(run)...) {
		if spec.Sealed != nil && !slices.Contains(hashes, *spec.Sealed) {
			hashes = append(hashes, *spec.Sealed)
		}
	}
	return hashes
}

func sidecarSpecs(run v1.TaskRun) []v1.RuntimeSpec {
	specs := make([]v1.RuntimeSpec, len(run.Sidecars))
	for i, sidecar := range run.Sidecars {
		specs[i] = sidecar.Spec
	}
	return specs
}

// EnvironmentOf is the Environment of the running task whose container holds address, for the resolver.
func (t *Tasks) EnvironmentOf(address string) (string, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, current := range t.tasks {
		if current.finished.IsZero() && current.address != "" && current.address == address {
			return current.run.Environment, true
		}
	}
	return "", false
}

// start runs a task from its start.
func (t *Tasks) start(current *task) {
	deadline, err := t.create(current)
	if err != nil {
		switch {
		case t.haltOf(current) != haltNone:
			t.end(current, nil, t.haltOf(current))
		case current.agent.Err() != nil:
			// The Agent stops: the next one runs the task if it never launched, and adopts it otherwise.
		default:
			t.fail(current, err)
		}
		return
	}
	t.watch(current, deadline)
}

// create pulls the task's images, makes and starts its container, sends its address, and starts its sidecars in its
// network namespace. It answers the task's deadline: its timeout from when its images were present and the other Servers
// let it in, since a large image on a slow link would otherwise leave its command no time to run.
func (t *Tasks) create(current *task) (time.Time, error) {
	r := t.Reconciler
	run, ctx := current.run, current.ctx
	if hashes := taskBundles(run); len(hashes) > 0 {
		if r.Artifacts == nil {
			return time.Time{}, errors.New("this Agent cannot open sealed bundles")
		}
		if err := r.Artifacts.Ensure(ctx, hashes); err != nil {
			return time.Time{}, fmt.Errorf("the sealed bundle: %w", err)
		}
	}
	bundle, err := t.pull(ctx, run.Spec)
	if err != nil {
		return time.Time{}, err
	}
	// Every image is present before the task starts, so its sidecars start at once beside it.
	for _, spec := range sidecarSpecs(run) {
		if _, err := t.pull(ctx, spec); err != nil {
			return time.Time{}, err
		}
	}
	deadline := t.now().Add(seconds(run.TimeoutSeconds))
	if err := r.Runtime.Remove(ctx, run.ID); err != nil {
		return time.Time{}, fmt.Errorf("the task's previous container was not removed: %w", err)
	}
	create := Create{ID: run.ID, Spec: run.Spec, Priority: run.Priority, Labels: map[string]string{
		LabelTask: run.ID, LabelApp: run.App, LabelEnvironment: run.Environment, LabelRole: run.Role,
		LabelWork: current.workID, LabelDeadline: deadline.UTC().Format(time.RFC3339),
	}}
	if current.job != "" {
		create.Labels[LabelCronJob] = current.job
	}
	if err := t.withBundle(&create, bundle); err != nil {
		return time.Time{}, err
	}
	if err := r.Runtime.Create(ctx, create); err != nil {
		return time.Time{}, fmt.Errorf("the container was not made: %w", err)
	}
	if err := r.Logs.NewRun(run.ID); err != nil {
		return time.Time{}, fmt.Errorf("the task's log: %w", err)
	}
	if err := t.writeMeta(run, nil); err != nil {
		return time.Time{}, fmt.Errorf("the task's log: %w", err)
	}
	if err := t.launch(current); err != nil {
		return time.Time{}, err
	}
	// An Agent that stops in the middle of the start would leave a task nobody saw start.
	var waited time.Duration
	started, err := r.Runtime.Start(context.WithoutCancel(ctx), run.ID, func(address string) error {
		from := t.now()
		defer func() { waited = t.now().Sub(from) }()
		return t.attached(current, address)
	})
	if err != nil {
		return time.Time{}, fmt.Errorf("the container did not start: %w", err)
	}
	return deadline.Add(waited), t.startSidecars(current, started.PID, nil)
}

// attached tells the address of the task's container and holds its process until the other Servers let it in: a command
// that connects at once to a container of another Server would otherwise find its packets dropped, and may give up. A
// cancel or a fence ends the wait and the task with it; the Agent stopping only ends the wait, since the next Agent
// adopts a running task.
func (t *Tasks) attached(current *task, address string) error {
	t.started(current, address)
	if t.Admitted != nil && address != "" {
		ctx, stop := context.WithTimeout(current.ctx, admittedWithin)
		defer stop()
		t.Admitted(ctx, address)
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			slog.Warn("a task starts before the other Servers let it in", "task", current.run.ID, "waited", admittedWithin)
		}
	}
	if t.haltOf(current) != haltNone {
		return errors.New("it was stopped before it ran")
	}
	return nil
}

// launch is the last step before the task's container starts. A Run now asks its lease again: an Agent that came back
// may no longer hold the Cron job.
func (t *Tasks) launch(current *task) error {
	if err := current.ctx.Err(); err != nil {
		return err
	}
	if current.job != "" && t.Admit != nil {
		if err := t.Admit(current.job); err != nil {
			return err
		}
	}
	if current.steps.launching == nil {
		return nil
	}
	if err := current.steps.launching(); err != nil {
		return fmt.Errorf("that it starts could not be kept on disk: %w", err)
	}
	return nil
}

// pull pulls a spec's image with its bundle's registry credential, and answers the bundle.
func (t *Tasks) pull(ctx context.Context, spec v1.RuntimeSpec) (*v1.SealedBundle, error) {
	bundle, err := t.Reconciler.sealedBundle(spec)
	if err != nil {
		return nil, fmt.Errorf("the sealed bundle: %w", err)
	}
	var credential *v1.RegistryCredential
	if bundle != nil {
		credential = bundle.Registry
	}
	if err := t.Reconciler.Runtime.Pull(ctx, spec.Image, credential); err != nil {
		return nil, fmt.Errorf("the image %s could not be pulled: %w", spec.Image, err)
	}
	return bundle, nil
}

// withBundle opens a container's sealed bundle into tmpfs and starts it through fastploy-init.
func (t *Tasks) withBundle(create *Create, bundle *v1.SealedBundle) error {
	if bundle == nil {
		return nil
	}
	mounts, err := t.Reconciler.Secrets.Prepare(create.ID, *bundle, create.Spec.User)
	if err != nil {
		return fmt.Errorf("the sealed bundle could not be opened into tmpfs: %w", err)
	}
	create.Init, create.Mounts = t.Reconciler.Init, mounts
	return nil
}

// startSidecars makes and starts each of the task's sidecars that has no running container in found, in the network
// namespace of the task's process pid.
func (t *Tasks) startSidecars(current *task, pid int, found []Container) error {
	r := t.Reconciler
	run, ctx := current.run, current.ctx
	for _, sidecar := range run.Sidecars {
		id := sidecarID(run.ID, sidecar.Name)
		if running := containerOf(found, id); running != nil && running.Task == TaskRunning {
			continue
		}
		bundle, err := t.pull(ctx, sidecar.Spec)
		if err != nil {
			return fmt.Errorf("the sidecar %s: %w", sidecar.Name, err)
		}
		if err := r.Runtime.Remove(ctx, id); err != nil {
			return fmt.Errorf("the sidecar %s's previous container was not removed: %w", sidecar.Name, err)
		}
		create := Create{ID: id, Spec: sidecar.Spec, Priority: run.Priority, JoinNetwork: fmt.Sprintf("/proc/%d/ns/net", pid),
			Labels: map[string]string{LabelSidecar: run.ID, LabelApp: run.App, LabelEnvironment: run.Environment,
				LabelWork: current.workID, LabelNetwork: NetworkJoined}}
		if err := t.withBundle(&create, bundle); err != nil {
			return fmt.Errorf("the sidecar %s: %w", sidecar.Name, err)
		}
		if err := r.Runtime.Create(ctx, create); err != nil {
			return fmt.Errorf("the sidecar %s's container was not made: %w", sidecar.Name, err)
		}
		if err := r.Logs.NewRun(id); err != nil {
			return fmt.Errorf("the sidecar %s's log: %w", sidecar.Name, err)
		}
		if _, err := r.Runtime.Start(ctx, id, nil); err != nil {
			return fmt.Errorf("the sidecar %s did not start: %w", sidecar.Name, err)
		}
	}
	return nil
}

// remove removes a task's container, its sidecars and their variables.
func (t *Tasks) remove(ctx context.Context, run v1.TaskRun) error {
	ids := []string{run.ID}
	for _, sidecar := range run.Sidecars {
		ids = append(ids, sidecarID(run.ID, sidecar.Name))
	}
	var failures []error
	for _, id := range ids {
		failures = append(failures, t.removeContainer(ctx, id))
	}
	return errors.Join(failures...)
}

func (t *Tasks) removeContainer(ctx context.Context, id string) error {
	if err := t.Reconciler.Runtime.Remove(ctx, id); err != nil {
		return fmt.Errorf("the container %s: %w", id, err)
	}
	if err := t.Reconciler.Secrets.Remove(id); err != nil {
		slog.Warn("a task's variables were not removed from tmpfs", "container", id, "error", err)
	}
	return nil
}

func containerOf(containers []Container, id string) *Container {
	for i := range containers {
		if containers[i].ID == id {
			return &containers[i]
		}
	}
	return nil
}

// started records the task's address and tells it.
func (t *Tasks) started(current *task, address string) {
	t.mu.Lock()
	current.address = address
	t.mu.Unlock()
	if current.steps.started != nil {
		current.steps.started(address)
	}
}

// watch waits for the task's exit, stopping it at its deadline or when cancelled; the Agent stopping leaves it running.
func (t *Tasks) watch(current *task, deadline time.Time) {
	exits, ok := t.exits(current)
	if !ok {
		return
	}
	timer := time.NewTimer(max(deadline.Sub(t.now()), 0))
	defer timer.Stop()
	grace := seconds(current.run.Spec.GracePeriodSeconds)
	select {
	case exit := <-exits:
		t.end(current, &exit, haltNone)
	case <-timer.C:
		t.end(current, t.stopTask(current, exits, grace), haltTimedOut)
	case <-current.halt:
		select {
		case exit := <-exits:
			// It exited before anything stopped it, so the end is its own.
			t.end(current, &exit, haltNone)
			return
		default:
		}
		why := t.haltOf(current)
		if why == haltFenced {
			// A fenced Run ends within G: its own grace when shorter.
			grace = min(grace, durationOr(t.FenceGrace, FenceGrace))
		}
		t.end(current, t.stopTask(current, exits, grace), why)
	case <-current.agent.Done():
		// The Agent stops; the next one adopts the running container.
	}
}

// exits is where the exit of the task's running container arrives. It answers false once the task ended otherwise, or the
// Agent stops; while containerd is away the task runs on, so it is waited for.
func (t *Tasks) exits(current *task) (<-chan Exit, bool) {
	for {
		exits, err := t.Reconciler.Runtime.Wait(current.agent, current.run.ID)
		if err == nil {
			return exits, true
		}
		containers, ok := t.list(current.agent)
		if !ok {
			return nil, false
		}
		found := taskContainer(containers, current.run.ID, current.workID)
		if found == nil || found.Task == TaskNone {
			t.lose(current)
			return nil, false
		}
		if found.Task == TaskStopped {
			t.end(current, found.Exit, haltNone)
			return nil, false
		}
		slog.Warn("a task's container is not watched yet", "task", current.run.ID, "error", err)
		if !sleep(current.agent, reconnectEvery) {
			return nil, false
		}
	}
}

// list answers the runtime's containers once it answers, and false once the Agent stops.
func (t *Tasks) list(ctx context.Context) ([]Container, bool) {
	for {
		containers, err := t.Reconciler.Runtime.List(ctx)
		if err == nil {
			return containers, true
		}
		slog.Warn("the tasks' containers cannot be read; trying again", "error", err)
		if !sleep(ctx, reconnectEvery) {
			return nil, false
		}
	}
}

// stopTask sends the task its stop signal, kills it after grace, and answers its exit, if it came.
func (t *Tasks) stopTask(current *task, exits <-chan Exit, grace time.Duration) *Exit {
	r := t.Reconciler
	ctx := context.WithoutCancel(current.ctx)
	signal, _ := stopSignal(current.run.Spec.StopSignal)
	for _, step := range []struct {
		signal syscall.Signal
		wait   time.Duration
	}{{signal, grace}, {syscall.SIGKILL, killWait}} {
		if err := r.Runtime.Signal(ctx, current.run.ID, step.signal); err != nil {
			break
		}
		timer := time.NewTimer(step.wait)
		select {
		case exit := <-exits:
			timer.Stop()
			return &exit
		case <-timer.C:
		}
	}
	return t.exitOf(ctx, current.run.ID)
}

// exitOf is the exit of a task's stopped container, nil when it has none.
func (t *Tasks) exitOf(ctx context.Context, id string) *Exit {
	containers, err := t.Reconciler.Runtime.List(ctx)
	if err != nil {
		return nil
	}
	for _, container := range containers {
		if container.Labels[LabelTask] == id && container.Task == TaskStopped {
			return container.Exit
		}
	}
	return nil
}

func (t *Tasks) haltOf(current *task) halt {
	t.mu.Lock()
	defer t.mu.Unlock()
	return current.halted
}

// lose finishes a task that may have started and whose process is gone without an exit anyone saw.
func (t *Tasks) lose(current *task) {
	t.finish(current, work.Outcome{State: v1.ResultFailed, Error: lostError,
		Output: t.Reconciler.Logs.Tail(current.run.ID, taskOutputBytes),
		Data:   v1.TaskResult{Address: t.addressOf(current), Lost: true}})
}

// fail finishes a task that never ran to an exit.
func (t *Tasks) fail(current *task, err error) {
	t.finish(current, work.Outcome{State: v1.ResultFailed, Error: capitalized(err.Error()),
		Data: v1.TaskResult{Address: t.addressOf(current)}})
}

// end finishes a task whose container ended (exit nil when its exit is unknown), saying what stopped it, if anything
// did.
func (t *Tasks) end(current *task, exit *Exit, stopped halt) {
	if stopped == haltNone && (exit == nil || exit.Unknown) {
		t.lose(current)
		return
	}
	t.mu.Lock()
	reason := current.haltReason
	t.mu.Unlock()
	result := v1.TaskResult{Address: t.addressOf(current), TimedOut: stopped == haltTimedOut,
		Cancelled: stopped == haltCancelled, Fenced: stopped == haltFenced}
	if exit != nil {
		code := exit.Code
		result.ExitCode, result.OOMKilled = &code, exit.OOMKilled
	}
	outcome := work.Outcome{State: v1.ResultFailed, Output: t.Reconciler.Logs.Tail(current.run.ID, taskOutputBytes),
		Data: result}
	switch {
	case result.Fenced:
		outcome.Error = fmt.Sprintf("This Server stopped it: %s.", reason)
	case result.Cancelled:
		outcome.Error = "The task was cancelled."
	case result.TimedOut:
		outcome.Error = fmt.Sprintf("The task ran past its %s and was stopped.", duration(current.run.TimeoutSeconds))
	case exit.OOMKilled:
		outcome.Error = fmt.Sprintf("The kernel killed the task for memory (exit code %d).", exit.Code)
	case exit.Code != 0:
		outcome.Error = fmt.Sprintf("The command exited with code %d.", exit.Code)
	default:
		outcome.State = v1.ResultSucceeded
	}
	t.finish(current, outcome)
}

// finish keeps how a task ended, then settles it. Without a record on disk, as when the disk is full, its container goes
// all the same, which may be what fills the disk: an Agent started before the record is written reports it lost.
func (t *Tasks) finish(current *task, outcome work.Outcome) {
	if current.steps.ending != nil {
		if err := current.steps.ending(outcome); err != nil {
			slog.Error("how a task ended was not kept before its container goes", "task", current.run.ID, "error", err)
		}
	}
	t.settle(current, outcome)
}

// settle removes what an ended task left, keeps its log, and tells how it ended: not before its container is gone, since
// whoever hears of the end takes the task to run no more and its volumes to be free. Its output is read again then: its
// last lines can reach the log after its exit, and a Backup's last line is its result.
func (t *Tasks) settle(current *task, outcome work.Outcome) {
	if !t.clear(current) {
		return
	}
	if output := t.Reconciler.Logs.Output(current.run.ID, taskOutputBytes); output != "" {
		outcome.Output = output
	}
	ended := t.now()
	if err := t.writeMeta(current.run, &ended); err != nil {
		slog.Warn("a task's end was not kept beside its log", "task", current.run.ID, "error", err)
	}
	t.mu.Lock()
	current.finished = ended
	t.mu.Unlock()
	current.stop()
	close(current.done)
	for current.steps.ended != nil {
		err := current.steps.ended(outcome)
		if err == nil {
			return
		}
		slog.Error("a task's outcome was not kept; trying again", "task", current.run.ID, "error", err)
		if !sleep(current.agent, reconnectEvery) {
			return
		}
	}
}

// clear removes an ended task's containers, trying again while one may still run. It answers false once the Agent stops
// first: the next one does it. Containers that stopped and cannot be removed are left to sweep.
func (t *Tasks) clear(current *task) bool {
	for {
		err := t.remove(context.WithoutCancel(current.ctx), current.run)
		if err == nil {
			return true
		}
		slog.Error("an ended task's containers were not removed", "task", current.run.ID, "error", err)
		containers, ok := t.list(current.agent)
		if !ok {
			return false
		}
		if !slices.ContainsFunc(containers, func(c Container) bool {
			return c.Task == TaskRunning && taskOf(c) == current.run.ID
		}) {
			return true
		}
		if !sleep(current.agent, reconnectEvery) {
			return false
		}
	}
}

// taskOf is the task a container belongs to, its own or as a sidecar; empty for any other container.
func taskOf(c Container) string {
	if id := c.Labels[LabelTask]; id != "" {
		return id
	}
	return c.Labels[LabelSidecar]
}

// sweep removes the containers of tasks that ended, which could not be removed when they did, and of tasks no record
// names: nothing else would ever stop or remove them. Resume and Adopt registered the tasks that go on.
func (t *Tasks) sweep(ctx context.Context) {
	containers, err := t.Reconciler.Runtime.List(ctx)
	if err != nil {
		return
	}
	for _, container := range containers {
		id := taskOf(container)
		if id == "" || t.goesOn(id) {
			continue
		}
		slog.Warn("removing the container of a task that ended", "task", id, "container", container.ID)
		if err := t.removeContainer(ctx, container.ID); err != nil {
			slog.Error("the container of a task that ended was not removed", "task", id, "error", err)
		}
	}
}

func (t *Tasks) goesOn(id string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	current, ok := t.tasks[id]
	return ok && current.finished.IsZero()
}

func (t *Tasks) addressOf(current *task) *string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return optionalText(current.address)
}

// Resume takes over the tasks a previous Agent handed over (work.Config.Held): each is registered at once, so no other
// task of its Cron job starts and its bundles stay, and goes on as resume says once containerd answers.
func (t *Tasks) Resume(ctx context.Context, entries []work.Entry) {
	t.Reconciler.init()
	t.prune()
	for _, entry := range entries {
		if entry.Work.Kind != v1.KindTaskRun || entry.State != v1.ResultRunning || !entry.Started {
			continue
		}
		follow := t.itemSteps(entry.Work.ID)
		run, whole := heldTask(entry)
		job := ""
		if run.CronJob != nil {
			job = *run.CronJob
		}
		current, err := t.add(ctx, entry.Work.ID, run, job, follow)
		if err != nil {
			if err := follow.ended(work.Failed(err)); err != nil {
				slog.Error("a task's outcome was not journalled", "work", entry.Work.ID, "error", err)
			}
			continue
		}
		if entry.Ended != nil {
			t.goroutines.Go(func() { t.settle(current, entry.Ended.Outcome()) })
			continue
		}
		t.goroutines.Go(func() { t.resume(current, entry.Launched || !whole, entry.Work.Deadline) })
	}
}

// heldTask is the task of a journalled item. One another version of the Agent journalled may not read whole: what does
// read is enough to watch or remove its container, and not to start it.
func heldTask(entry work.Entry) (run v1.TaskRun, whole bool) {
	if payload, err := entry.Work.DecodePayload(); err == nil {
		return *payload.(*v1.TaskRun), true
	}
	if err := json.Unmarshal(entry.Work.Payload, &run); err != nil {
		slog.Error("a task's item cannot be read", "work", entry.Work.ID, "error", err)
	}
	return run, false
}

// resume goes on with a task a previous Agent left: a running container is watched to its deadline, and a stopped one
// ends the task with its exit. A task that launched, or whose container has no process, may have run, so it is lost; one
// that never launched runs from its start, unless the time it had to start by passed.
func (t *Tasks) resume(current *task, launched bool, startBy time.Time) {
	containers, ok := t.list(current.agent)
	if !ok {
		return
	}
	found := taskContainer(containers, current.run.ID, current.workID)
	switch {
	case found != nil && found.Task != TaskNone:
		t.adopt(current, found, containers)
	case found != nil || launched:
		t.lose(current)
	case !t.now().Before(startBy):
		t.fail(current, errors.New(awayError))
	default:
		t.start(current)
	}
}

// Adopt takes over a scheduled Run of the Cron job job a previous Agent started, which never starts again. One that
// ended already only leaves its container to remove.
func (t *Tasks) Adopt(ctx context.Context, run v1.TaskRun, job string, ended bool, follow steps) error {
	current, err := t.add(ctx, "", run, job, follow)
	if err != nil {
		return err
	}
	t.goroutines.Go(func() {
		if ended {
			t.settle(current, work.Outcome{})
			return
		}
		t.resume(current, true, time.Time{})
	})
	return nil
}

// taskContainer is the container of the task id that the item workID started, or nil.
func taskContainer(containers []Container, id, workID string) *Container {
	for i := range containers {
		if containers[i].Labels[LabelTask] == id && containers[i].Labels[LabelWork] == workID {
			return &containers[i]
		}
	}
	return nil
}

// adopt takes over a task's container from the containers listed: a stopped one ends with its exit; a running one is
// watched to its deadline, its sidecars started again when the previous Agent stopped before they ran.
func (t *Tasks) adopt(current *task, found *Container, containers []Container) {
	run := current.run
	t.mu.Lock()
	current.address = found.Labels[LabelAddress]
	t.mu.Unlock()
	if found.Task == TaskStopped {
		t.end(current, found.Exit, haltNone)
		return
	}
	slog.Info("adopted a running task", "task", run.ID, "pid", found.PID)
	// The previous Agent may have stopped before it told the address.
	t.started(current, found.Labels[LabelAddress])
	deadline, err := time.Parse(time.RFC3339, found.Labels[LabelDeadline])
	if err != nil {
		deadline = t.now().Add(seconds(run.TimeoutSeconds))
	}
	if err := t.startSidecars(current, found.PID, containers); err != nil {
		switch {
		case t.haltOf(current) != haltNone:
			t.end(current, nil, t.haltOf(current))
		case current.agent.Err() != nil:
		default:
			// The task cannot do its work without them: it stops, and its result says why.
			t.fail(current, err)
		}
		return
	}
	t.watch(current, deadline)
}

// Keep removes the containers ended tasks left and the logs of tasks that ended more than a day ago, now and every 10
// minutes, until ctx ends.
func (t *Tasks) Keep(ctx context.Context) {
	t.Reconciler.init()
	ticker := time.NewTicker(pruneEvery)
	defer ticker.Stop()
	for {
		t.sweep(ctx)
		t.prune()
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// prune removes the logs of tasks that ended more than taskLogsKept ago.
func (t *Tasks) prune() {
	directory := t.Reconciler.Logs.Directory
	entries, err := os.ReadDir(directory)
	if err != nil {
		return
	}
	cutoff := t.now().Add(-taskLogsKept)
	for _, entry := range entries {
		meta, ok := t.readMeta(entry.Name())
		if !ok || meta.FinishedAt == nil || meta.FinishedAt.After(cutoff) {
			continue
		}
		if err := t.Reconciler.Logs.Remove(entry.Name()); err != nil {
			slog.Warn("an ended task's logs were not removed", "task", entry.Name(), "error", err)
			continue
		}
		t.mu.Lock()
		if current, ok := t.tasks[entry.Name()]; ok && !current.finished.IsZero() {
			delete(t.tasks, entry.Name())
		}
		t.mu.Unlock()
	}
}

func (t *Tasks) metaPath(id string) string {
	return filepath.Join(t.Reconciler.Logs.dir(id), taskMeta)
}

func (t *Tasks) writeMeta(run v1.TaskRun, finished *time.Time) error {
	data, err := json.Marshal(taskMetaFile{App: run.App, Environment: run.Environment, FinishedAt: finished})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(t.Reconciler.Logs.dir(run.ID), 0o700); err != nil {
		return err
	}
	return statefile.Write(t.metaPath(run.ID), data, 0o600)
}

func (t *Tasks) readMeta(id string) (taskMetaFile, bool) {
	var meta taskMetaFile
	if !replicaID.MatchString(id) {
		return meta, false
	}
	data, err := os.ReadFile(t.metaPath(id))
	if errors.Is(err, fs.ErrNotExist) || err != nil {
		return meta, false
	}
	return meta, json.Unmarshal(data, &meta) == nil
}

// lookup is a task's Environment and a channel closed once it ended: one this Agent runs or ran, or one whose
// log a previous Agent kept.
func (t *Tasks) lookup(id string) (environment string, done <-chan struct{}, ok bool) {
	t.mu.Lock()
	current, known := t.tasks[id]
	t.mu.Unlock()
	if known {
		return current.run.Environment, current.done, true
	}
	meta, found := t.readMeta(id)
	if !found {
		return "", nil, false
	}
	ended := make(chan struct{})
	close(ended)
	return meta.Environment, ended, true
}

func optionalText(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// duration says a timeout in minutes when it is whole minutes, in seconds otherwise.
func duration(n int) string {
	switch {
	case n == 60:
		return "1 minute"
	case n%60 == 0:
		return fmt.Sprintf("%d minutes", n/60)
	case n == 1:
		return "1 second"
	}
	return fmt.Sprintf("%d seconds", n)
}

func capitalized(text string) string {
	if text == "" || text[0] < 'a' || text[0] > 'z' {
		return text
	}
	return string(text[0]-'a'+'A') + text[1:]
}
