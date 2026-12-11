package runtime

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// fakeVolumes stages volumes in memory and records each mount and unmount.
type fakeVolumes struct {
	mu     sync.Mutex
	staged map[string]bool
	owners map[string]*v1.ContainerUser
	calls  []string
	fail   string
	opened chan struct{}
}

func newFakeVolumes(staged ...string) *fakeVolumes {
	volumes := &fakeVolumes{staged: map[string]bool{}, owners: map[string]*v1.ContainerUser{},
		opened: make(chan struct{})}
	for _, volume := range staged {
		volumes.staged[volume] = true
	}
	return volumes
}

func (f *fakeVolumes) Stage(_ context.Context, volume string, owner *v1.ContainerUser) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if volume == f.fail {
		return "", errors.New("the image is missing")
	}
	if !f.staged[volume] {
		f.calls = append(f.calls, "mount "+volume)
	}
	f.staged[volume], f.owners[volume] = true, owner
	return "/run/fastploy/volumes/" + volume, nil
}

func (f *fakeVolumes) StageSnapshot(_ context.Context, snapshot string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.staged[snapshot] {
		f.calls = append(f.calls, "mount snapshot "+snapshot)
	}
	f.staged[snapshot] = true
	return "/run/fastploy/volumes/" + snapshot, nil
}

func (f *fakeVolumes) Unstage(_ context.Context, volume string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.staged[volume] {
		f.calls = append(f.calls, "unmount "+volume)
	}
	delete(f.staged, volume)
	return nil
}

func (f *fakeVolumes) Staged(context.Context) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var staged []string
	for volume := range f.staged {
		staged = append(staged, volume)
	}
	slices.Sort(staged)
	return staged, nil
}

func (f *fakeVolumes) Opened() <-chan struct{} {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.opened
}

// open has every volume stage from here on, as once the volume filesystem is mounted.
func (f *fakeVolumes) open() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fail = ""
	close(f.opened)
	f.opened = make(chan struct{})
}

func (f *fakeVolumes) took() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.calls)
}

func volumeCreate(id string, volumes ...v1.VolumeMount) Create {
	return Create{ID: id, Labels: map[string]string{LabelReplica: id},
		Spec: v1.RuntimeSpec{User: &v1.ContainerUser{UID: 999, GID: 999}, Volumes: volumes}}
}

// Each container binds its volumes from one staging mount: a shared volume is unmounted only once the last container
// that binds it is removed, and a read-only bind stays read-only.
func TestAVolumeIsStagedOnceForEveryContainerThatBindsIt(t *testing.T) {
	ctx := context.Background()
	runtime, volumes := newFakeRuntime(), newFakeVolumes()
	bound := newWithVolumes(runtime, volumes)
	data := v1.VolumeMount{Volume: "vol-data", Path: "/var/lib/data"}
	if err := bound.Create(ctx, volumeCreate("r-a", data)); err != nil {
		t.Fatal(err)
	}
	if err := bound.Create(ctx, volumeCreate("r-b", v1.VolumeMount{Volume: "vol-data", Path: "/data", ReadOnly: true},
		v1.VolumeMount{Volume: "vol-cache", Path: "/cache"})); err != nil {
		t.Fatal(err)
	}
	a, _ := runtime.container("r-a")
	b, _ := runtime.container("r-b")
	if a.labels[LabelVolumes] != "vol-data" || b.labels[LabelVolumes] != "vol-data,vol-cache" ||
		a.labels[LabelReplica] != "r-a" {
		t.Fatalf("labels %v, %v", a.labels, b.labels)
	}
	want := []Mount{{Source: "/run/fastploy/volumes/vol-data", Destination: "/data", Volume: true, ReadOnly: true},
		{Source: "/run/fastploy/volumes/vol-cache", Destination: "/cache", Volume: true}}
	if !slices.Equal(b.create.Mounts, want) {
		t.Fatalf("mounts %+v", b.create.Mounts)
	}
	if owner := volumes.owners["vol-data"]; owner == nil || owner.UID != 999 {
		t.Fatalf("staged for %+v", owner)
	}
	if err := bound.Remove(ctx, "r-a"); err != nil {
		t.Fatal(err)
	}
	if err := bound.Remove(ctx, "r-b"); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(volumes.took(), ", "); got != "mount vol-data, mount vol-cache, unmount vol-cache, "+
		"unmount vol-data" {
		t.Fatalf("volumes %s", got)
	}
}

// A Volume Backup's task binds a snapshot of the volume: staged by its own name, always read-only whatever the mount
// says, counted by that name after a restart, and unmounted once its task is removed. The volume itself is not
// staged.
func TestATaskBindsASnapshotReadOnly(t *testing.T) {
	ctx := context.Background()
	runtime, volumes := newFakeRuntime(), newFakeVolumes()
	bound := newWithVolumes(runtime, volumes)
	snapshot := "snap-1"
	if err := bound.Create(ctx, volumeCreate("t-backup", v1.VolumeMount{Volume: "vol-data", Path: "/data",
		Snapshot: &snapshot})); err != nil {
		t.Fatal(err)
	}
	task, _ := runtime.container("t-backup")
	want := []Mount{{Source: "/run/fastploy/volumes/snap-1", Destination: "/data", Volume: true, ReadOnly: true}}
	if !slices.Equal(task.create.Mounts, want) || task.labels[LabelVolumes] != "snap-1" {
		t.Fatalf("mounts %+v, labels %v", task.create.Mounts, task.labels)
	}
	restarted := newWithVolumes(runtime, volumes)
	if err := restarted.Remove(ctx, "t-backup"); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(volumes.took(), ", "); got != "mount snapshot snap-1, unmount snap-1" {
		t.Fatalf("volumes %s", got)
	}
}

// After an Agent restart the users come from the containers' labels: a volume a container still binds stays mounted
// whatever else is removed, and a volume no container binds is unmounted.
func TestAnAgentRestartUnmountsNothingInUse(t *testing.T) {
	ctx := context.Background()
	runtime, volumes := newFakeRuntime(), newFakeVolumes("vol-data", "vol-left")
	runtime.adopt("r-a", map[string]string{LabelReplica: "r-a", LabelVolumes: "vol-data"}, TaskRunning)
	runtime.adopt("r-b", map[string]string{LabelReplica: "r-b"}, TaskRunning)
	bound := newWithVolumes(runtime, volumes)
	if err := bound.Remove(ctx, "r-b"); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(volumes.took(), ", "); got != "unmount vol-left" {
		t.Fatalf("volumes %s", got)
	}
	if staged, _ := volumes.Staged(ctx); !slices.Equal(staged, []string{"vol-data"}) {
		t.Fatalf("staged %v", staged)
	}
	if err := bound.Remove(ctx, "r-a"); err != nil {
		t.Fatal(err)
	}
	if staged, _ := volumes.Staged(ctx); len(staged) != 0 {
		t.Fatalf("staged %v", staged)
	}
}

// A volume that cannot be staged fails the container and unmounts what it staged for it; without the volume
// filesystem a container with volumes is refused, and one without starts.
func TestAContainerWhoseVolumeFailsIsNotMade(t *testing.T) {
	ctx := context.Background()
	runtime, volumes := newFakeRuntime(), newFakeVolumes()
	volumes.fail = "vol-missing"
	bound := newWithVolumes(runtime, volumes)
	err := bound.Create(ctx, volumeCreate("r-a", v1.VolumeMount{Volume: "vol-data", Path: "/data"},
		v1.VolumeMount{Volume: "vol-missing", Path: "/missing"}))
	if err == nil || !strings.Contains(err.Error(), "the volume vol-missing: the image is missing") {
		t.Fatalf("error %v", err)
	}
	if _, made := runtime.container("r-a"); made {
		t.Fatal("the container was made")
	}
	if staged, _ := volumes.Staged(ctx); len(staged) != 0 {
		t.Fatalf("staged %v", staged)
	}
	without := newWithVolumes(runtime, nil)
	if err := without.Create(ctx, volumeCreate("r-b", v1.VolumeMount{Volume: "vol-data", Path: "/data"})); !errors.Is(
		err, errNoVolumes) {
		t.Fatalf("error %v", err)
	}
	if err := without.Create(ctx, volumeCreate("r-c")); err != nil {
		t.Fatal(err)
	}
}

// A document refuses a volume that names no image, a path that is not absolute and clean, and two volumes on one path.
func TestTheDocumentRefusesBadVolumes(t *testing.T) {
	for name, volumes := range map[string][]v1.VolumeMount{
		"cannot name an image":          {{Volume: "../escape", Path: "/data"}},
		"not an absolute, clean path":   {{Volume: "vol-a", Path: "/data/../etc"}},
		"is not an absolute":            {{Volume: "vol-a", Path: "/"}},
		"two volumes are mounted at /a": {{Volume: "vol-a", Path: "/a"}, {Volume: "vol-b", Path: "/a"}},
		"the snapshot":                  {{Volume: "vol-a", Path: "/a", Snapshot: new("../s")}},
	} {
		replica := testReplica("r-a")
		replica.Spec.Volumes = volumes
		err := Validate(v1.WorkloadsDesired{Replicas: []v1.Replica{replica}})
		if err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// A Replica whose volumes cannot be staged, as after a boot that could not mount their filesystem, starts as soon as
// they open and counts its crashes from there, however long the wait for its next try has grown.
func TestAReplicaStartsAsSoonAsItsVolumesOpen(t *testing.T) {
	fake, volumes := newFakeRuntime(), newFakeVolumes()
	volumes.fail = "vol-data"
	r := newTestReconciler(t, fake)
	r.Volumes = volumes
	r.Backoff = func(int) time.Duration { return time.Hour }
	runReconciler(t, r)
	bound := testReplica("r-a")
	bound.Spec.Volumes = []v1.VolumeMount{{Volume: "vol-data", Path: "/data"}}
	apply(t, r, "1", bound)
	eventually(t, "it waits", func() bool { return phaseOf(r, "r-a") == v1.PhaseBackoff })
	if status := statusOf(r, "r-a"); status.Crashes != 1 {
		t.Fatalf("status %+v", status)
	}
	volumes.open()
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	if status := statusOf(r, "r-a"); status.Crashes != 0 {
		t.Fatalf("status %+v", status)
	}
	fake.exitTask("r-a", 1, false)
	eventually(t, "it waits after an exit", func() bool { return phaseOf(r, "r-a") == v1.PhaseBackoff })
	volumes.open()
	eventually(t, "it runs again", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
}
