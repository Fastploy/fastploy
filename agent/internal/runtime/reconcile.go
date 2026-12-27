package runtime

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/netip"
	"slices"
	"strconv"
	"sync"
	"syscall"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	// syncEvery is how often the reconciler compares the runtime with the document unasked.
	syncEvery = 30 * time.Second
	// orphanGrace is how long a container no document names gets after SIGTERM.
	orphanGrace = 10 * time.Second
	// killWait bounds the wait for a container's exit after SIGKILL.
	killWait = 30 * time.Second
)

// Reconciler keeps the containers the workloads document describes running: one supervisor per Replica, replaced when
// its spec changes and retired when the document drops it. It never stops a container because the Agent stops.
type Reconciler struct {
	Runtime Runtime
	Store   Store
	Logs    Logs
	// Artifacts keeps the sealed bundles the document names; nil refuses a document that names one.
	Artifacts *Artifacts
	// Secrets is where a container's bundle is opened into tmpfs, and Init is fastploy-init on the host, which starts
	// each container of a sealed bundle.
	Secrets Secrets
	Init    string
	// Volumes stages the volumes containers bind; nil fails every container that binds one.
	Volumes Volumes
	// WAL gives the PostgreSQL WAL streams their spools and storage credentials; nil fails every WAL stream.
	WAL *WALStreams
	// Views makes the views of the images containers mount (containerd on a Server), MountHost mounts them in the host's
	// namespace (SystemMountHost when nil) under ImageMountsDirectory (SystemImageMountsDirectory when empty); without
	// Views, every container with image mounts fails.
	Views                ImageViews
	MountHost            MountHost
	ImageMountsDirectory string
	// Check makes the check a probe describes for a container; Checks{Runtime, DialInNetns, ListeningPorts}.For when
	// nil.
	Check func(id string, pid int, probe v1.Probe) check
	// Ports are the TCP ports a process listens on; ListeningPorts when nil.
	Ports func(pid int) []int
	Now   func() time.Time
	// Every is how often the runtime is compared with the document unasked; 30 seconds when zero.
	Every time.Duration
	// Backoff is the wait before a start after so many failures in a row; the default backoff when nil.
	Backoff func(crashes int) time.Duration
	// KeepSealed is the sealed bundles something else still uses, such as the tasks that run (Tasks.Sealed), which
	// pruning keeps; nil keeps none.
	KeepSealed func() []string
	// OnChange is told each time a Replica's container changes, or its supervisor comes or goes: the event journal's
	// Recorder.Changed. It must not block.
	OnChange func(replica string)
	// Known is what was last reported of a Replica (Journal.Known), which a running container a previous Agent left goes
	// on from; nil knows nothing.
	Known func(replica string) (v1.ContainerStatus, bool)
	// OnRevision is told that a document of another revision was applied: a rollout waits for the report that names it,
	// and a document that changes no container makes no event. It must not block.
	OnRevision func()
	// Released is told each document once it is kept, before the document is acknowledged, and returns once every Run
	// of a Cron job the document no longer gives this Server ended (Cron.Released): a job moves to another Server only
	// after this one acknowledged a document without it. Nil when the Agent fires no Cron jobs.
	Released func(ctx context.Context, document v1.WorkloadsDesired)
	// Admitted waits until the Compute's other Servers let the container at address in, or ctx ends
	// (netstack.Private.Admitted); nil waits for nothing.
	Admitted func(ctx context.Context, address string)
	// Fences is the Server's lease (Lease): a Continuous PostgreSQL it fenced stops within FenceGrace and does not
	// start, nor does a Replica binding a volume restored on another Server, nor, until the Server heard in this boot,
	// one binding any volume (fenceView.of). Nil fences nothing.
	Fences Fences
	// FenceGrace bounds a fenced container's stop signal before SIGKILL; the lease's G (FenceGrace) when zero.
	FenceGrace time.Duration

	// exec is Runtime with the containers' variables handed to every exec'd process.
	exec Runtime
	// images mounts the containers' images, and mounts an image added to a running container's spec.
	images  *withImageMounts
	mu      sync.Mutex
	applied *Applied
	healthy bool
	// synced is set once a sync made a supervisor for every Replica of the document.
	synced      bool
	supervisors map[string]*supervisor
	// retiring are the supervisors whose containers are being stopped, by Replica ID, each closed once it is gone.
	retiring map[string]chan struct{}
	// leaving are those supervisors, whose status still names the container's address and Environment.
	leaving map[*supervisor]bool
	kick    chan struct{}
	once    sync.Once
}

func (r *Reconciler) init() {
	r.once.Do(func() {
		r.supervisors = map[string]*supervisor{}
		r.retiring = map[string]chan struct{}{}
		r.leaving = map[*supervisor]bool{}
		r.kick = make(chan struct{}, 1)
		if r.Now == nil {
			r.Now = time.Now
		}
		if r.Backoff == nil {
			r.Backoff = backoff
		}
		if r.Ports == nil {
			r.Ports = ListeningPorts
		}
		host := r.MountHost
		if host == nil && r.Views != nil {
			host = SystemMountHost{}
		}
		r.images = newWithImageMounts(r.Runtime, r.Views, host, r.ImageMountsDirectory)
		r.Runtime = newWithVolumes(r.images, r.Volumes)
		r.exec = withVariables{Runtime: r.Runtime, secrets: r.Secrets}
		if r.Check == nil {
			r.Check = Checks{Runtime: r.exec, Dial: DialInNetns, Ports: r.Ports}.For
		}
	})
}

// Execute is the workloads.desired executor: the sealed bundles the document names are downloaded and kept first, so a
// document on disk always has its bundles beside it; then the document is checked, kept on disk and handed to the
// supervisors, and the bundles no Replica names any more are deleted. It does not wait for images or containers; the
// containers' state is the runtime's to report.
func (r *Reconciler) Execute(ctx context.Context, item v1.Work, payload any) work.Outcome {
	document := *payload.(*v1.WorkloadsDesired)
	if err := r.current(*item.Revision, document); err != nil {
		return work.Failed(err)
	}
	if hashes := sealedHashes(document); len(hashes) > 0 && r.Artifacts != nil {
		if err := Validate(document); err != nil {
			return work.Failed(err)
		}
		if err := r.Artifacts.Ensure(ctx, hashes); err != nil {
			return work.Failed(err)
		}
	}
	if err := r.Apply(Applied{Revision: *item.Revision, Document: document}); err != nil {
		return work.Failed(err)
	}
	if r.Released != nil {
		r.Released(ctx, document)
	}
	if r.Artifacts != nil {
		keep := map[string]bool{}
		for _, hash := range sealedHashes(document) {
			keep[hash] = true
		}
		if r.KeepSealed != nil {
			for _, hash := range r.KeepSealed() {
				keep[hash] = true
			}
		}
		if err := r.Artifacts.Prune(keep); err != nil {
			slog.Warn("sealed bundles no Replica names were not deleted", "error", err)
		}
	}
	return work.Outcome{State: v1.ResultSucceeded,
		Output: fmt.Sprintf("Workloads revision %s applied: %d Replicas, %d Cron jobs.", *item.Revision,
			len(document.Replicas), len(document.CronJobs))}
}

// CronJobs are the Cron jobs of the applied document and its ownership, and false before there is one: Cron's Jobs.
func (r *Reconciler) CronJobs() ([]v1.CronJob, []v1.OwnershipEpoch, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.applied == nil {
		return nil, nil, false
	}
	return r.applied.Document.CronJobs, r.applied.Document.Ownership, true
}

// Load takes the document on disk as the applied one, unless one was applied already, so the lease and Cron judge
// what this Server holds from the start (Run loads it too).
func (r *Reconciler) Load() error {
	applied, err := r.Store.Load()
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.applied == nil {
		r.applied = applied
	}
	return nil
}

// Ownership is the applied document's revision, nil before the first, and the fenceable workloads it gives this
// Server: the lease's Owned.
func (r *Reconciler) Ownership() (*string, []v1.OwnershipEpoch) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.applied == nil {
		return nil, nil
	}
	revision := r.applied.Revision
	return &revision, r.applied.Document.Ownership
}

// Generation is the applied document's generation, 0 before the first: what a heartbeat reports (Lease.Generation).
func (r *Reconciler) Generation() int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.applied == nil {
		return 0
	}
	return r.applied.Document.Generation
}

// current refuses a document older than the one applied: a lower generation, or the same generation with
// another revision. Only a control plane restored from an earlier point sends one; it then holds what the Server ran
// before the time it lost, and applying it would stop what the Server started since. The Server keeps the newer
// document until the control plane, having taken this Server's generation from its heartbeats, sends a later one.
// Generation 0 is a document without one, which never counts as older.
func (r *Reconciler) current(revision string, document v1.WorkloadsDesired) error {
	r.mu.Lock()
	applied := r.applied
	r.mu.Unlock()
	if applied == nil {
		kept, err := r.Store.Load()
		if err != nil || kept == nil {
			return nil
		}
		applied = kept
	}
	have := applied.Document.Generation
	older := document.Generation < have || (document.Generation == have && have > 0 && revision != applied.Revision)
	if !older {
		return nil
	}
	return fmt.Errorf("the workloads document of generation %d is older than the one this Server applied "+
		"(generation %d, revision %s): the control plane was restored from an earlier point, so this Server keeps "+
		"running the newer one until the control plane sends a later generation", document.Generation, have,
		applied.Revision)
}

// Apply checks the document, keeps it and wakes the reconciler. A document older than the applied one is refused.
func (r *Reconciler) Apply(applied Applied) error {
	r.init()
	if err := Validate(applied.Document); err != nil {
		return err
	}
	if err := r.current(applied.Revision, applied.Document); err != nil {
		return err
	}
	for _, hash := range sealedHashes(applied.Document) {
		if r.Artifacts == nil || !r.Artifacts.Has(hash) {
			return fmt.Errorf("the sealed bundle %s is not on this Server", short(hash))
		}
	}
	if err := r.Store.Save(applied); err != nil {
		return fmt.Errorf("the workloads document was not kept: %w", err)
	}
	r.mu.Lock()
	revised := r.applied == nil || r.applied.Revision != applied.Revision
	r.applied = &applied
	r.mu.Unlock()
	if revised && r.OnRevision != nil {
		r.OnRevision()
	}
	select {
	case r.kick <- struct{}{}:
	default:
	}
	return nil
}

// Run applies the document on disk, then keeps the containers as the documents say until ctx ends. The containers
// keep running when it returns.
func (r *Reconciler) Run(ctx context.Context) error {
	r.init()
	if err := r.Load(); err != nil {
		slog.Error("the workloads document on disk cannot be read; containers are left as they are until the next one",
			"error", err)
	}
	every := r.Every
	if every == 0 {
		every = syncEvery
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		r.sync(ctx)
		select {
		case <-ctx.Done():
			r.waitSupervisors()
			return nil
		case <-r.kick:
		case <-ticker.C:
		}
	}
}

func (r *Reconciler) waitSupervisors() {
	r.mu.Lock()
	supervisors := make([]*supervisor, 0, len(r.supervisors))
	for _, s := range r.supervisors {
		supervisors = append(supervisors, s)
	}
	r.mu.Unlock()
	for _, s := range supervisors {
		<-s.done
	}
}

// sync starts, replaces and retires supervisors so there is one per Replica of the document, and removes the
// containers no Replica owns. Before the first document, nothing is touched.
func (r *Reconciler) sync(ctx context.Context) {
	// Removing a spool can take long, and every DNS query of a container waits for the lock (EnvironmentOf). A stream
	// starts only from the next sync, so none writes to a spool that is being removed.
	if streams, synced := r.superviseAll(ctx); synced {
		r.WAL.Collect(streams)
	}
}

// superviseAll is sync without the WAL spools: it answers the policies whose WAL stream the document names, and false
// when it changed nothing.
func (r *Reconciler) superviseAll(ctx context.Context) (map[string]bool, bool) {
	containers, err := r.Runtime.List(ctx)
	fences := r.fenceView()
	r.mu.Lock()
	defer r.mu.Unlock()
	r.healthy = err == nil
	if err != nil {
		if ctx.Err() == nil {
			slog.Warn("Fastploy's containerd does not answer", "error", err)
		}
		return nil, false
	}
	if r.applied == nil {
		return nil, false
	}
	found := map[string]Container{}
	for _, container := range containers {
		found[container.ID] = container
	}
	wanted := map[string]bool{}
	streams := map[string]bool{}
	for _, replica := range r.applied.Document.Replicas {
		wanted[replica.ID] = true
		if replica.WALStream != nil {
			streams[replica.WALStream.Policy] = true
		}
		r.supervise(ctx, replica, fences.of(replica), found)
	}
	for id, s := range r.supervisors {
		if !wanted[id] {
			delete(r.supervisors, id)
			r.retire(s, false)
			r.changed(id)
		}
	}
	r.synced = true
	for id, container := range found {
		_, owned := r.supervisors[id]
		_, stopping := r.retiring[id]
		if container.Labels[LabelReplica] == id && !owned && !stopping {
			r.removeOrphan(id)
		}
	}
	return streams, true
}

// supervise keeps the Replica's supervisor, updating it when only its App, Environment or drain changed, or replaces it.
// A Replica the lease fences (fence, why) is kept as one whose state is STOP, its container stopped within G.
func (r *Reconciler) supervise(ctx context.Context, replica v1.Replica, fence string, found map[string]Container) {
	if fence != "" {
		replica.State = v1.ReplicaStop
	}
	hash := specHash(replica)
	current := r.supervisors[replica.ID]
	if current != nil && current.hash == hash && current.runs == running(replica.State) {
		current.update(replica)
		return
	}
	var after <-chan struct{}
	if current != nil {
		after = r.retire(current, fence != "")
	} else if stopping, ok := r.retiring[replica.ID]; ok {
		after = stopping
	}
	var adopt *Container
	if container, ok := found[replica.ID]; ok && current == nil && after == nil {
		adopt = &container
	}
	next := newSupervisor(r, replica, hash, after, adopt)
	if !next.runs {
		next.status.Phase = stoppingPhase(current, after, adopt)
	}
	next.status.Address = leavingAddress(current, adopt, next.runs)
	next.fence = fence
	next.goOn()
	r.supervisors[replica.ID] = next
	r.changed(replica.ID)
	go next.run(ctx)
}

// admittedWithin bounds a container's wait for the other Servers to let it in (Admitted). They usually do within a
// second or two; a slow control plane took 9, and one that is away must not keep an App or a Cron job from running.
const admittedWithin = 15 * time.Second

// awaitAdmitted holds a container that has its address, before its process runs, until the other Servers let it in or
// ctx ends: an App or a command that connects at once to a container of another Server, such as its database, would
// otherwise find its packets dropped, and may give up. A container that starts again at the address it had waits for
// nothing.
func (r *Reconciler) awaitAdmitted(ctx context.Context, id, address string) {
	if r.Admitted == nil || address == "" {
		return
	}
	ctx, stop := context.WithTimeout(ctx, admittedWithin)
	defer stop()
	r.Admitted(ctx, address)
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		slog.Warn("a container starts before the other Servers let it in", "container", id, "waited", admittedWithin)
	}
}

// leavingAddress is the address of the container a new supervisor waits for, stops or starts again, nil without one. It
// stays the Replica's until that container is gone: while it finishes its work, its DNS queries (EnvironmentOf) and its
// Traffic rules still go by it. A container that ended while no Agent ran, as when its Server restarted, starts again at
// the address the other Servers know. An adopted container that runs on names its own (adopted), and one of another
// spec goes at once.
func leavingAddress(current *supervisor, adopt *Container, runs bool) *string {
	if current != nil {
		current.mu.Lock()
		defer current.mu.Unlock()
		return current.status.Address
	}
	if adopt != nil && runs != (adopt.Task == TaskRunning) {
		return addressOf(adopt.Labels[LabelAddress])
	}
	return nil
}

// stoppingPhase is what a Replica told to stop says until its container is gone: what that container was doing, and
// never PULLING, which the control plane would show as pulling its image.
func stoppingPhase(current *supervisor, after <-chan struct{}, adopt *Container) string {
	if current != nil {
		current.mu.Lock()
		phase := current.status.Phase
		current.mu.Unlock()
		if phase != v1.PhasePulling {
			return phase
		}
		return v1.PhaseStopped
	}
	if after != nil || (adopt != nil && adopt.Task == TaskRunning) {
		return v1.PhaseRunning
	}
	return v1.PhaseStopped
}

func (r *Reconciler) changed(replica string) {
	if r.OnChange != nil {
		r.OnChange(replica)
	}
}

// Synced says whether a sync made a supervisor for every Replica of the document: until then, a Replica missing from
// Status is no removal.
func (r *Reconciler) Synced() bool {
	r.init()
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.synced
}

func running(state v1.ReplicaState) bool { return state != v1.ReplicaStop }

// retire stops a supervisor and then its container, in the background, and returns a channel closed once the
// container is gone, within G when the lease fenced it. Its logs stay until housekeeping removes them (logRetention),
// so the control plane still reads how a Replica that left the document ended.
func (r *Reconciler) retire(s *supervisor, fenced bool) <-chan struct{} {
	gone := make(chan struct{})
	r.retiring[s.id] = gone
	r.leaving[s] = true
	go func() {
		defer close(gone)
		s.cancel()
		<-s.done
		spec := s.spec()
		signal, _ := stopSignal(spec.StopSignal)
		// The container of the supervisor before may still be stopping: a second signal would cut its work short, but a
		// fence does not wait. Either way both are done before the next container is made, or one would remove it.
		if !fenced {
			waitGone(s.after)
		}
		r.stop(context.Background(), s.id, spec.PreStop, signal, r.stopGrace(spec, fenced))
		waitGone(s.after)
		r.mu.Lock()
		delete(r.leaving, s)
		if r.retiring[s.id] == gone {
			delete(r.retiring, s.id)
		}
		r.mu.Unlock()
	}()
	return gone
}

// waitGone waits for a container being stopped, none when gone is nil.
func waitGone(gone <-chan struct{}) {
	if gone != nil {
		<-gone
	}
}

// removeOrphan stops and removes a Fastploy container no Replica owns, such as one whose Replica left the document
// while the Agent was stopped. Its logs stay, as a retired Replica's do.
func (r *Reconciler) removeOrphan(id string) {
	gone := make(chan struct{})
	r.retiring[id] = gone
	go func() {
		defer close(gone)
		slog.Info("removing a container no Replica owns", "container", id)
		r.stop(context.Background(), id, nil, syscall.SIGTERM, orphanGrace)
		r.mu.Lock()
		delete(r.retiring, id)
		r.mu.Unlock()
	}()
}

// stop runs a running container's stop command, sends it its stop signal, kills it once grace passed since the stop
// began, and removes it.
func (r *Reconciler) stop(ctx context.Context, id string, preStop *[]string, signal syscall.Signal, grace time.Duration) {
	if exits, err := r.Runtime.Wait(ctx, id); err == nil {
		grace = max(grace-r.runPreStop(ctx, id, preStop, grace/2), minStopGrace)
		if r.Runtime.Signal(ctx, id, signal) == nil && !waitExit(ctx, exits, grace) {
			if err := r.Runtime.Signal(ctx, id, syscall.SIGKILL); err == nil {
				waitExit(ctx, exits, killWait)
			}
		}
	}
	if err := r.Runtime.Remove(ctx, id); err != nil {
		slog.Error("a container was not removed", "container", id, "error", err)
		return
	}
	if err := r.Secrets.Remove(id); err != nil {
		slog.Warn("a container's variables were not removed from tmpfs", "container", id, "error", err)
	}
}

// minStopGrace is the least time a container gets after its stop signal, however long its stop command took.
const minStopGrace = 2 * time.Second

// runPreStop runs a spec's stop command in the running container for at most budget, half the grace period, and
// answers how long it took. A command that fails or runs out of time is logged, and the stop goes on.
func (r *Reconciler) runPreStop(ctx context.Context, id string, command *[]string, budget time.Duration) time.Duration {
	if command == nil || len(*command) == 0 || budget <= 0 {
		return 0
	}
	started := r.Now()
	running, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	if err := (Checks{Runtime: r.exec}).command(running, id, *command); err != nil {
		slog.Warn("a container's stop command failed; it stops anyway", "container", id, "error", err)
	}
	return r.Now().Sub(started)
}

// sealedBundle opens the bundle a spec names, or nil when it names none.
func (r *Reconciler) sealedBundle(spec v1.RuntimeSpec) (*v1.SealedBundle, error) {
	if spec.Sealed == nil {
		return nil, nil
	}
	if r.Artifacts == nil {
		return nil, errors.New("this Agent cannot open sealed bundles")
	}
	bundle, err := r.Artifacts.Bundle(*spec.Sealed)
	if err != nil {
		return nil, err
	}
	return &bundle, nil
}

// ExecRuntime is the runtime for a process exec'd in a container: it receives the container's variables.
func (r *Reconciler) ExecRuntime() Runtime {
	r.init()
	return r.exec
}

func waitExit(ctx context.Context, exits <-chan Exit, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-exits:
		return true
	case <-timer.C:
		return false
	case <-ctx.Done():
		return false
	}
}

// Status is the applied revision, whether containerd answers, and each Replica's container, in the document's order.
func (r *Reconciler) Status() v1.RuntimeContainers {
	r.init()
	status, supervisors := r.observed()
	for _, s := range supervisors {
		status.Containers = append(status.Containers, s.snapshot())
	}
	return status
}

// observed is Status without its containers, and their supervisors: the snapshots are slow, and every DNS query of a
// container waits for the lock (EnvironmentOf).
func (r *Reconciler) observed() (v1.RuntimeContainers, []*supervisor) {
	r.mu.Lock()
	defer r.mu.Unlock()
	status := v1.RuntimeContainers{Healthy: r.healthy, Containers: []v1.ContainerStatus{}}
	if r.applied == nil {
		return status, nil
	}
	revision := r.applied.Revision
	status.Revision = &revision
	var supervisors []*supervisor
	for _, replica := range r.applied.Document.Replicas {
		if s := r.supervisors[replica.ID]; s != nil {
			supervisors = append(supervisors, s)
		}
	}
	return status, supervisors
}

// Desired is the applied document's Replicas, and false before the Agent knows one.
func (r *Reconciler) Desired() ([]v1.Replica, bool) {
	r.init()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.applied == nil {
		return nil, false
	}
	return slices.Clone(r.applied.Document.Replicas), true
}

// VolumeLimits are the applied document's volumes that grow by themselves.
func (r *Reconciler) VolumeLimits() []v1.VolumeLimit {
	r.init()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.applied == nil {
		return nil
	}
	return slices.Clone(r.applied.Document.Volumes)
}

// Replica is the Replica of the applied document with the ID, if any.
func (r *Reconciler) Replica(id string) (v1.Replica, bool) {
	r.init()
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.applied == nil {
		return v1.Replica{}, false
	}
	for _, replica := range r.applied.Document.Replicas {
		if replica.ID == id {
			return replica, true
		}
	}
	return v1.Replica{}, false
}

// Retired is the Environment of a Replica that left the document and whose log this Server still keeps, and a channel
// closed once its container is gone, which ends a follow of that log.
func (r *Reconciler) Retired(id string) (environment string, gone <-chan struct{}, ok bool) {
	r.init()
	environment, ok = r.Logs.owner(id)
	if !ok {
		return "", nil, false
	}
	r.mu.Lock()
	stopping, found := r.retiring[id]
	r.mu.Unlock()
	if found {
		return environment, stopping, true
	}
	ended := make(chan struct{})
	close(ended)
	return environment, ended, true
}

// EnvironmentOf is the Environment of the Replica whose container holds address on the container network: the
// resolver answers a container only with its own Environment's names.
func (r *Reconciler) EnvironmentOf(address netip.Addr) (string, bool) {
	r.init()
	r.mu.Lock()
	// A container that is stopping asks too, also once its Replica left the document. The running ones come first, as one
	// of them may have been given its address.
	supervisors := slices.AppendSeq(slices.Collect(maps.Values(r.supervisors)), maps.Keys(r.leaving))
	r.mu.Unlock()
	want := address.String()
	for _, s := range supervisors {
		s.mu.Lock()
		found, environment := s.status.Address != nil && *s.status.Address == want, s.replica.Environment
		s.mu.Unlock()
		if found {
			return environment, true
		}
	}
	return "", false
}

// PID is the process ID of the init process of the Replica's running container, as the host sees it; 0 when its
// container is not running.
func (r *Reconciler) PID(id string) int {
	r.init()
	r.mu.Lock()
	s := r.supervisors[id]
	r.mu.Unlock()
	if s == nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.pid
}

func restartsOf(container *Container) int {
	if container == nil {
		return 0
	}
	return countLabel(container.Labels[LabelRestarts])
}

// crashesOf reads the crashes in a row a container a previous Agent left was made after. A container without a task,
// as every container is once its Server restarted, did not crash: its next run starts the count at 0.
func crashesOf(container *Container) int {
	if container == nil || container.Task == TaskNone {
		return 0
	}
	return countLabel(container.Labels[LabelCrashes])
}

func countLabel(value string) int {
	n, err := strconv.Atoi(value)
	if err != nil || n < 0 {
		return 0
	}
	return n
}
