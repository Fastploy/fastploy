package runtime

import (
	"context"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// supervisor runs one Replica's container: it pulls the image, makes and starts the container, runs its checks, and
// starts it again after the backoff when it exits, until the reconciler cancels it.
type supervisor struct {
	r *Reconciler
	// id, hash and runs never change: another spec, or a change between running and STOP, makes a new supervisor.
	id   string
	hash string
	runs bool
	// after closes once the previous supervisor of the same Replica removed its container.
	after <-chan struct{}
	// adopt is the container a previous Agent left, found by its labels.
	adopt  *Container
	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}

	// ensuring is set while images are mounted into the running container (mountImages), renewing while a renewed
	// certificate is written into it and reloaded (renewCertificate).
	ensuring atomic.Bool
	renewing atomic.Bool

	mu      sync.Mutex
	replica v1.Replica
	status  v1.ContainerStatus
	pid     int
	// startupFailed is the startup check's last failure, when it is why the container was stopped.
	startupFailed error
	// fence is why the lease keeps a Replica the document runs stopped (fenceView.of), set before run.
	fence string
}

func newSupervisor(r *Reconciler, replica v1.Replica, hash string, after <-chan struct{}, adopt *Container) *supervisor {
	ctx, cancel := context.WithCancel(context.Background())
	return &supervisor{r: r, id: replica.ID, hash: hash, runs: running(replica.State), after: after, adopt: adopt, ctx: ctx, cancel: cancel,
		done: make(chan struct{}), replica: replica, status: v1.ContainerStatus{ID: replica.ID, App: replica.App,
			Environment: replica.Environment, Phase: v1.PhasePulling, Restarts: restartsOf(adopt),
			Crashes: crashesOf(adopt), Ports: []int{}}}
}

// update takes a Replica whose spec changed only where its container stays: its App, Environment, drain, the images
// it mounts or the certificate it serves, which a running container gets at once.
func (s *supervisor) update(replica v1.Replica) {
	s.mu.Lock()
	s.replica = replica
	moved := s.status.App != replica.App || s.status.Environment != replica.Environment
	s.status.App, s.status.Environment = replica.App, replica.Environment
	running := s.pid > 0
	s.mu.Unlock()
	// Every sync comes through here: saying each time that the container changed would have them all looked at again.
	if moved {
		s.r.changed(s.id)
	}
	if running && replica.Spec.ImageMounts != nil && s.ensuring.CompareAndSwap(false, true) {
		go s.mountImages(replica.Spec.ImageMounts)
	}
	if running && replica.Spec.Certificate != nil && s.renewing.CompareAndSwap(false, true) {
		go s.renewCertificate(replica.Spec)
	}
	if replica.WALStream != nil {
		s.markDraining(replica)
	}
}

// mountImages mounts the images of the spec the running container does not have yet; each sync tries again after a
// failure.
func (s *supervisor) mountImages(mounts *v1.ImageMounts) {
	defer s.ensuring.Store(false)
	if err := s.r.images.Ensure(s.ctx, s.id, mounts); err != nil && s.ctx.Err() == nil {
		slog.Warn("an image was not mounted into a running container", "replica", s.id, "error", err)
	}
}

// snapshot is the container's status with the ports it listens on. Reading those walks the kernel's connections, which
// takes milliseconds a container, so it holds no lock.
func (s *supervisor) snapshot() v1.ContainerStatus {
	s.mu.Lock()
	status, pid := s.status, s.pid
	s.mu.Unlock()
	if pid > 0 && status.Phase != v1.PhaseBackoff {
		status.Ports = s.r.Ports(pid)
	}
	if status.Ports == nil {
		status.Ports = []int{}
	}
	return status
}

func (s *supervisor) set(change func(status *v1.ContainerStatus)) {
	s.mu.Lock()
	change(&s.status)
	s.mu.Unlock()
	s.r.changed(s.id)
}

func (s *supervisor) spec() v1.RuntimeSpec {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.replica.Spec
}

func (s *supervisor) current() v1.Replica {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.replica
}

// run supervises until the reconciler cancels it or the Agent stops (parent ends), leaving the container running.
func (s *supervisor) run(parent context.Context) {
	defer close(s.done)
	ctx, stop := context.WithCancel(s.ctx)
	defer stop()
	go func() {
		select {
		case <-parent.Done():
			stop()
		case <-ctx.Done():
		}
	}()
	if s.after != nil {
		select {
		case <-s.after:
			// Another container may be given the address now.
			s.set(func(status *v1.ContainerStatus) { status.Address = nil })
		case <-ctx.Done():
			return
		}
	}
	if !s.runs {
		s.stopped(ctx)
		return
	}
	if s.current().WALStream != nil && s.r.WAL != nil && s.r.WAL.Credentials != nil {
		go s.keepWALCredential(ctx)
	}
	crashes := s.snapshot().Crashes
	exit, ran := s.adopted(ctx)
	for ctx.Err() == nil {
		if exit != nil {
			crashes = nextCrashes(crashes, ran)
			opened := s.volumesOpened()
			if !s.backoff(ctx, *exit, crashes, opened) {
				return
			}
			crashes = s.crashesOnceOpened(opened, crashes)
		}
		// Taken before the start, so volumes that open while it fails are not missed.
		opened := s.volumesOpened()
		pid, err := s.start(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			crashes++
			delay := s.r.Backoff(crashes)
			s.set(func(status *v1.ContainerStatus) {
				status.Phase, status.Crashes = v1.PhaseBackoff, crashes
				status.Message = text(fmt.Sprintf("%s; Fastploy tries again in %s.", err, delay))
			})
			slog.Warn("a container did not start", "replica", s.id, "error", err)
			if !sleepUntil(ctx, delay, opened) {
				return
			}
			exit, crashes = nil, s.crashesOnceOpened(opened, crashes)
			continue
		}
		started := s.r.Now()
		exit = s.watch(ctx, pid)
		ran = s.r.Now().Sub(started)
	}
}

// volumesOpened closes when this Replica's volumes can be staged again (Volumes.Opened); nil, which never closes, for
// one without volumes.
func (s *supervisor) volumesOpened() <-chan struct{} {
	if s.r.Volumes == nil || len(s.spec().Volumes) == 0 {
		return nil
	}
	return s.r.Volumes.Opened()
}

// crashesOnceOpened is the count the next start goes on from: none once the volumes opened, since what failed before
// says nothing about a start with them.
func (s *supervisor) crashesOnceOpened(opened <-chan struct{}, crashes int) int {
	select {
	case <-opened:
		s.set(func(status *v1.ContainerStatus) { status.Crashes = 0 })
		return 0
	default:
		return crashes
	}
}

// stopped makes sure a Replica whose state is STOP, or that the lease fences, has no container: a fenced one, such as
// one a previous Agent left running, stops within G and says why.
func (s *supervisor) stopped(ctx context.Context) {
	spec := s.spec()
	signal, _ := stopSignal(spec.StopSignal)
	s.r.stop(ctx, s.id, spec.PreStop, signal, s.r.stopGrace(spec, s.fence != ""))
	if ctx.Err() != nil {
		// Another supervisor took over while the container still stops, or the Agent ends.
		return
	}
	s.set(func(status *v1.ContainerStatus) {
		status.Phase, status.Ready, status.StartedAt, status.ReadySince = v1.PhaseStopped, false, nil, nil
		status.Address = nil
		if s.fence != "" {
			status.Message = text(s.fence)
		}
	})
}

// sameStart is how far apart the two times of one start may be: when the Agent saw it start, and when the kernel says
// its process did.
const sameStart = 5 * time.Second

// goOn has a running container a previous Agent left go on from its last reported status: an Agent that restarts, as
// for its update, changes nothing about it, and one said not to be ready until its next check would leave its private
// address meanwhile.
func (s *supervisor) goOn() {
	container := s.adopt
	if !s.runs || s.r.Known == nil || container == nil || container.Task != TaskRunning ||
		container.Labels[LabelSpec] != s.hash {
		return
	}
	known, ok := s.r.Known(s.id)
	if !ok || known.StartedAt == nil || known.Restarts != s.status.Restarts ||
		known.StartedAt.Sub(container.StartedAt).Abs() > sameStart {
		return
	}
	known.App, known.Environment = s.status.App, s.status.Environment
	known.Address = addressOf(container.Labels[LabelAddress])
	s.status, s.pid = known, container.PID
}

// adopted takes over the container a previous Agent left: a running one is watched without a restart, a stopped one
// counts as an exit, and one made from another spec is removed. It answers the exit to handle, if any.
func (s *supervisor) adopted(ctx context.Context) (*Exit, time.Duration) {
	container := s.adopt
	if container == nil {
		return nil, 0
	}
	if container.Labels[LabelSpec] != s.hash {
		if err := s.r.Runtime.Remove(ctx, container.ID); err != nil {
			slog.Warn("a container of an older spec was not removed", "replica", container.ID, "error", err)
		}
		return nil, 0
	}
	switch container.Task {
	case TaskRunning:
		slog.Info("adopted a running container", "replica", container.ID, "pid", container.PID)
		s.reopenVariables()
		// Its counters go on from its own start, so a start at the adoption would read as a restart that used it all.
		started := container.StartedAt
		if started.IsZero() {
			started = s.r.Now()
		}
		s.set(func(status *v1.ContainerStatus) {
			if status.StartedAt == nil {
				status.StartedAt = &started
			}
			status.Address = addressOf(container.Labels[LabelAddress])
		})
		exit := s.watch(ctx, container.PID)
		return exit, s.r.Now().Sub(started)
	case TaskStopped:
		return container.Exit, 0
	case TaskNone:
	}
	return nil, 0
}

// reopenVariables opens an adopted container's sealed bundle into tmpfs again when its variables are not there, so
// processes exec'd in it still receive them.
func (s *supervisor) reopenVariables() {
	spec := s.spec()
	if spec.Sealed == nil || s.r.Secrets.Prepared(s.id) {
		return
	}
	bundle, err := s.r.sealedBundle(spec)
	if err == nil {
		_, err = s.r.Secrets.Prepare(s.id, *bundle, spec.User)
	}
	if err != nil {
		slog.Warn("an adopted container's variables were not opened again", "replica", s.id, "error", err)
	}
}

// start pulls the image, makes a fresh container and starts it, as a Pod's restart does.
func (s *supervisor) start(ctx context.Context) (int, error) {
	spec := s.spec()
	bundle, err := s.r.sealedBundle(spec)
	if err != nil {
		return 0, fmt.Errorf("the sealed bundle: %w", err)
	}
	var credential *v1.RegistryCredential
	if bundle != nil {
		credential = bundle.Registry
	}
	s.set(func(status *v1.ContainerStatus) { status.Phase = v1.PhasePulling })
	if err := s.r.Runtime.Pull(ctx, spec.Image, credential); err != nil {
		return 0, fmt.Errorf("the image %s could not be pulled: %w", spec.Image, err)
	}
	id := s.id
	if err := s.r.Runtime.Remove(ctx, id); err != nil {
		return 0, fmt.Errorf("the previous container was not removed: %w", err)
	}
	s.mu.Lock()
	replica, restarts, crashes, address := s.replica, s.status.Restarts, s.status.Crashes, s.status.Address
	s.mu.Unlock()
	create := Create{ID: id, Spec: spec, Priority: replica.Priority, Labels: map[string]string{
		LabelReplica: id, LabelApp: replica.App, LabelEnvironment: replica.Environment, LabelRole: replica.Role,
		LabelSpec: s.hash, LabelRestarts: strconv.Itoa(restarts), LabelCrashes: strconv.Itoa(crashes),
	}}
	if bundle != nil {
		mounts, err := s.r.Secrets.Prepare(id, *bundle, spec.User)
		if err != nil {
			return 0, fmt.Errorf("the sealed bundle could not be opened into tmpfs: %w", err)
		}
		create.Init, create.Mounts = s.r.Init, mounts
	}
	if replica.WALStream != nil {
		mounts, err := s.r.WAL.Mounts(s.r.Secrets, id, *replica.WALStream, spec.User, replica.State == v1.ReplicaDrain)
		if err != nil {
			return 0, fmt.Errorf("the WAL stream: %w", err)
		}
		create.Mounts = append(create.Mounts, mounts...)
	}
	if spec.Certificate != nil {
		mount, err := s.r.writeCertificate(id, spec)
		if err != nil {
			return 0, fmt.Errorf("the certificate could not be written: %w", err)
		}
		// A new container loads the chain as it starts.
		if err := s.r.Secrets.markReloaded(id, chainFingerprint(spec.Certificate.Chain)); err != nil {
			return 0, fmt.Errorf("the certificate could not be recorded: %w", err)
		}
		create.Mounts = append(create.Mounts, mount)
	}
	if address != nil {
		create.Labels[LabelAddress] = *address
	}
	if err := s.r.Runtime.Create(ctx, create); err != nil {
		return 0, fmt.Errorf("the container was not made: %w", err)
	}
	if err := s.r.Logs.NewRun(id); err != nil {
		return 0, fmt.Errorf("the container's log: %w", err)
	}
	if err := s.r.Logs.Own(id, replica.Environment); err != nil {
		return 0, fmt.Errorf("the container's log: %w", err)
	}
	started, err := s.r.Runtime.Start(ctx, id, func(address string) error {
		s.set(func(status *v1.ContainerStatus) { status.Address = addressOf(address) })
		s.r.awaitAdmitted(ctx, id, address)
		return ctx.Err()
	})
	if err != nil {
		return 0, fmt.Errorf("the container did not start: %w", err)
	}
	now := s.r.Now()
	s.set(func(status *v1.ContainerStatus) { status.StartedAt = &now })
	return started.PID, nil
}

// watch runs the container's checks until it exits, and answers its exit; nil when ctx ended first.
func (s *supervisor) watch(ctx context.Context, pid int) *Exit {
	exits, err := s.r.Runtime.Wait(ctx, s.id)
	if err != nil {
		now := s.r.Now()
		return &Exit{Code: -1, At: now}
	}
	s.mu.Lock()
	s.pid, s.startupFailed = pid, nil
	s.mu.Unlock()
	checks, stopChecks := context.WithCancel(ctx)
	defer stopChecks()
	go s.check(checks, pid)
	select {
	case exit := <-exits:
		stopChecks()
		s.mu.Lock()
		s.pid = 0
		s.mu.Unlock()
		return &exit
	case <-ctx.Done():
		return nil
	}
}

// check runs the startup check, then the readiness check. A startup check that fails stops the container, which is
// then started again like a crash. A container that was ready as the Agent took it over (goOn) stays so until its
// readiness check fails.
func (s *supervisor) check(ctx context.Context, pid int) {
	spec := s.spec()
	id := s.id
	s.mu.Lock()
	ready := s.status.Ready
	s.mu.Unlock()
	if ready {
		if spec.Readiness != nil {
			watchReadiness(ctx, *spec.Readiness, s.r.Check(id, pid, *spec.Readiness), true, s.ready)
		}
		return
	}
	s.set(func(status *v1.ContainerStatus) {
		status.Phase, status.Message, status.Ready, status.ReadySince = v1.PhaseStarting, nil, false, nil
	})
	if spec.Startup != nil {
		// Each failure is reported while the container starts, so the control plane can say what the check got
		// back, such as a 404 for a path the App does not serve, before the threshold restarts it.
		failed := func(err error) {
			s.set(func(status *v1.ContainerStatus) { status.Message = text("The startup check fails: " + err.Error()) })
		}
		if err := awaitStartup(ctx, *spec.Startup, s.r.Check(id, pid, *spec.Startup), failed); err != nil {
			if ctx.Err() == nil {
				s.failStartup(ctx, *spec.Startup, err)
			}
			return
		}
	}
	s.set(func(status *v1.ContainerStatus) { status.Phase = v1.PhaseRunning })
	if spec.Readiness == nil {
		s.ready(true, nil)
		return
	}
	watchReadiness(ctx, *spec.Readiness, s.r.Check(id, pid, *spec.Readiness), false, s.ready)
}

func (s *supervisor) ready(ready bool, err error) {
	now := s.r.Now()
	s.set(func(status *v1.ContainerStatus) {
		status.Ready = ready
		if ready {
			status.ReadySince, status.Message = &now, nil
			return
		}
		status.ReadySince = nil
		status.Message = text("The readiness check fails: " + err.Error())
	})
}

// failStartup stops a container whose startup check failed: the stop signal, then SIGKILL after
// the grace period.
func (s *supervisor) failStartup(ctx context.Context, probe v1.Probe, err error) {
	s.mu.Lock()
	s.startupFailed = fmt.Errorf("the startup check failed %d times in a row: %w", probe.FailureThreshold, err)
	s.mu.Unlock()
	spec := s.spec()
	signal, _ := stopSignal(spec.StopSignal)
	if err := s.r.Runtime.Signal(ctx, s.id, signal); err != nil {
		return
	}
	if sleep(ctx, seconds(spec.GracePeriodSeconds)) {
		_ = s.r.Runtime.Signal(ctx, s.id, syscall.SIGKILL)
	}
}

// backoff records the exit and waits before the next start, or until its volumes opened; false when ctx ended first.
func (s *supervisor) backoff(ctx context.Context, exit Exit, crashes int, opened <-chan struct{}) bool {
	delay := s.r.Backoff(crashes)
	output := s.r.Logs.Output(s.id, crashOutputBytes)
	s.mu.Lock()
	reason := s.startupFailed
	s.mu.Unlock()
	s.set(func(status *v1.ContainerStatus) {
		status.Restarts, status.Crashes = status.Restarts+1, crashes
		status.Phase, status.Ready, status.ReadySince, status.StartedAt = v1.PhaseBackoff, false, nil, nil
		status.LastExit = &v1.ContainerExit{Code: exit.Code, Signal: signalName(exit.Code), OOMKilled: exit.OOMKilled,
			FinishedAt: exit.At.UTC(), Output: output}
		status.Message = text(fmt.Sprintf("%s; it starts again in %s.", exitReason(exit, reason), delay))
	})
	slog.Info("a container exited", "replica", s.id, "code", exit.Code, "oomKilled", exit.OOMKilled,
		"restartIn", delay)
	return sleepUntil(ctx, delay, opened)
}

// exitReason says in words why a container's run ended.
func exitReason(exit Exit, startupFailed error) string {
	switch {
	case startupFailed != nil:
		return "The container was stopped because " + startupFailed.Error()
	case exit.OOMKilled:
		return "The container was stopped for using more memory than its limit"
	case signalName(exit.Code) != nil:
		return fmt.Sprintf("The container was ended by %s (exit code %d)", *signalName(exit.Code), exit.Code)
	case exit.Code < 0:
		return "The container's process could not be watched"
	}
	return fmt.Sprintf("The container exited with code %d", exit.Code)
}

func text(value string) *string { return &value }

// addressOf is a container's address as the status carries it: null without one.
func addressOf(address string) *string {
	if address == "" {
		return nil
	}
	return &address
}
