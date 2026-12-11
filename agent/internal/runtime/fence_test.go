package runtime

import (
	"context"
	"maps"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// fakeFences is a lease whose word the test sets.
type fakeFences struct {
	mu      sync.Mutex
	fenced  map[string]string
	unheard bool
}

func (f *fakeFences) Allowed(workload string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, fenced := f.fenced[workload]
	return !fenced
}

func (f *fakeFences) Fenced() map[string]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return maps.Clone(f.fenced)
}

func (f *fakeFences) Heard() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return !f.unheard
}

func (f *fakeFences) set(change func(f *fakeFences)) {
	f.mu.Lock()
	change(f)
	f.mu.Unlock()
}

// stagedVolumes stages every volume in a directory of its own, as the Server's volume filesystem would.
type stagedVolumes struct{ root string }

func (v stagedVolumes) Stage(_ context.Context, volume string, _ *v1.ContainerUser) (string, error) {
	return v.root + "/" + volume, nil
}
func (v stagedVolumes) StageSnapshot(_ context.Context, snapshot string) (string, error) {
	return v.root + "/" + snapshot, nil
}
func (stagedVolumes) Unstage(context.Context, string) error    { return nil }
func (stagedVolumes) Staged(context.Context) ([]string, error) { return nil, nil }
func (stagedVolumes) Opened() <-chan struct{}                  { return nil }

// fencedReconciler is a test reconciler under fences, whose volumes stage.
func fencedReconciler(t *testing.T, fake *fakeRuntime, fences *fakeFences) *Reconciler {
	r := newTestReconciler(t, fake)
	r.Fences, r.Volumes = fences, stagedVolumes{root: t.TempDir()}
	return r
}

// postgresReplica is a Continuous PostgreSQL database's Replica: its stop signal is the image's (PostgreSQL's fast
// shutdown), its grace a minute, and it binds its volume.
func postgresReplica(id string) v1.Replica {
	replica := testReplica(id)
	replica.Spec.StopSignal = new("SIGINT")
	replica.Spec.GracePeriodSeconds = 60
	replica.Spec.Volumes = []v1.VolumeMount{{Volume: "vol-" + id, Path: "/var/lib/fp-postgres"}}
	return replica
}

func applyOwned(t *testing.T, r *Reconciler, revision string, owned []v1.OwnershipEpoch, replicas ...v1.Replica) {
	t.Helper()
	document := v1.WorkloadsDesired{Replicas: replicas, Ownership: owned}
	if err := r.Apply(Applied{Revision: revision, Document: document}); err != nil {
		t.Fatal(err)
	}
}

func TestAFencedContinuousPostgresStopsWithItsFastShutdownWithinGThenSIGKILL(t *testing.T) {
	fake := newFakeRuntime()
	// The database does not finish its shutdown: only SIGKILL ends it.
	fake.ignore[syscall.SIGINT] = true
	fences := &fakeFences{fenced: map[string]string{}}
	r := fencedReconciler(t, fake, fences)
	r.FenceGrace = 300 * time.Millisecond
	runReconciler(t, r)
	database := postgresReplica("r-a")
	owned := []v1.OwnershipEpoch{{Workload: PostgresWorkload(database.App), Epoch: 1}}
	applyOwned(t, r, "1", owned, database, testReplica("r-b"))
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })

	started := time.Now()
	fences.set(func(f *fakeFences) {
		f.fenced[PostgresWorkload(database.App)] = "the lease expired and no member of the takeover set answered"
	})
	r.Kick()
	eventually(t, "it is gone", func() bool {
		_, ok := fake.container("r-a")
		return !ok && phaseOf(r, "r-a") == v1.PhaseStopped
	})
	if waited := time.Since(started); waited >= 30*time.Second {
		t.Fatalf("the fenced database stopped after %s, its own grace rather than G", waited)
	}
	// The database's own calls, in order: the other Replica's may come between them.
	calls := strings.Join(slices.DeleteFunc(fake.called(), func(call string) bool {
		return !strings.HasSuffix(call, " r-a") && !strings.Contains(call, " r-a ")
	}), "\n")
	if !strings.Contains(calls, "signal r-a SIGINT\nsignal r-a SIGKILL\nremove r-a") {
		t.Fatalf("calls:\n%s", calls)
	}
	status := statusOf(r, "r-a")
	if status.Phase != v1.PhaseStopped || status.Message == nil || !strings.Contains(*status.Message, "fenced") {
		t.Fatalf("status %+v", status)
	}
	// It never starts while fenced, and the other Replica is untouched.
	starts := fake.count("start r-a")
	r.Kick()
	eventually(t, "another pass", func() bool { return fake.count("start r-b") == 1 && phaseOf(r, "r-b") == v1.PhaseRunning })
	if fake.count("start r-a") != starts {
		t.Fatal("the fenced database started again")
	}
	// A renewal that lets it run starts it again.
	fences.set(func(f *fakeFences) { f.fenced = map[string]string{} })
	r.Kick()
	eventually(t, "it runs again", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
}

func TestADatabaseTheServerDoesNotOwnAsContinuousIsNeverFencedByThePostgresRule(t *testing.T) {
	fake := newFakeRuntime()
	fences := &fakeFences{fenced: map[string]string{}}
	r := fencedReconciler(t, fake, fences)
	runReconciler(t, r)
	database := postgresReplica("r-a")
	fences.set(func(f *fakeFences) { f.fenced[PostgresWorkload(database.App)] = "an old fence" })
	applyOwned(t, r, "1", nil, database)
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
}

func TestAReplicaWhoseVolumeWasRestoredElsewhereNeverStarts(t *testing.T) {
	fake := newFakeRuntime()
	fences := &fakeFences{fenced: map[string]string{}}
	r := fencedReconciler(t, fake, fences)
	runReconciler(t, r)
	shop := postgresReplica("r-a")
	shop.Spec.StopSignal = new("SIGTERM")
	applyOwned(t, r, "1", nil, shop)
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	fences.set(func(f *fakeFences) {
		f.fenced[VolumeWorkload("vol-r-a")] = "Server b answered that it moved at epoch 1"
	})
	r.Kick()
	eventually(t, "it stopped", func() bool {
		_, ok := fake.container("r-a")
		return !ok && phaseOf(r, "r-a") == v1.PhaseStopped
	})
	status := statusOf(r, "r-a")
	if status.Message == nil || !strings.Contains(*status.Message, "restored on another Server") {
		t.Fatalf("status %+v", status)
	}
}

func TestAfterARebootNothingBindingAVolumeStartsBeforeTheServerHeard(t *testing.T) {
	fake := newFakeRuntime()
	fences := &fakeFences{fenced: map[string]string{}, unheard: true}
	r := fencedReconciler(t, fake, fences)
	runReconciler(t, r)
	stateless := testReplica("r-b")
	applyOwned(t, r, "1", nil, postgresReplica("r-a"), stateless)
	eventually(t, "the stateless Replica runs", func() bool { return phaseOf(r, "r-b") == v1.PhaseRunning })
	if fake.count("start r-a") != 0 || phaseOf(r, "r-a") != v1.PhaseStopped {
		t.Fatalf("a Replica binding a volume started before the Server heard: %v", fake.called())
	}
	if message := statusOf(r, "r-a").Message; message == nil || !strings.Contains(*message, "Waiting to hear") {
		t.Fatalf("message %v", message)
	}
	fences.set(func(f *fakeFences) { f.unheard = false })
	r.Kick()
	eventually(t, "it runs once heard", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
}
