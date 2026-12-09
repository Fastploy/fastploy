package runtime

import (
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	vectorImage  = "ghcr.io/fastploy/postgres@sha256:1111111111111111111111111111111111111111111111111111111111111111"
	postgisImage = "ghcr.io/fastploy/postgres@sha256:2222222222222222222222222222222222222222222222222222222222222222"
)

// fakeViews makes views in memory and records each one made and removed.
type fakeViews struct {
	mu    sync.Mutex
	views map[string]string
	calls []string
	fail  string
}

func newFakeViews() *fakeViews { return &fakeViews{views: map[string]string{}} }

func (f *fakeViews) View(_ context.Context, image, key string) ([]HostMount, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if image == f.fail {
		return nil, errors.New("manifest unknown")
	}
	if _, ok := f.views[key]; !ok {
		f.calls = append(f.calls, "view "+key)
	}
	f.views[key] = image
	return []HostMount{{Type: "bind", Source: "/snapshots/" + key, Options: []string{"ro", "rbind"}}}, nil
}

func (f *fakeViews) RemoveView(_ context.Context, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.views[key]; ok {
		f.calls = append(f.calls, "remove "+key)
	}
	delete(f.views, key)
	return nil
}

func (f *fakeViews) Views(_ context.Context, prefix string) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var keys []string
	for key := range f.views {
		if strings.HasPrefix(key, prefix) {
			keys = append(keys, key)
		}
	}
	slices.Sort(keys)
	return keys, nil
}

func (f *fakeViews) took() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.calls)
}

// fakeMountHost keeps the host's mount table in memory: each mount point and what is mounted there.
type fakeMountHost struct {
	mu     sync.Mutex
	mounts map[string]string
	calls  []string
}

func newFakeMountHost() *fakeMountHost { return &fakeMountHost{mounts: map[string]string{}} }

func (f *fakeMountHost) Share(_ context.Context, directory string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, "share "+directory)
	f.mounts[directory] = "shared"
	return nil
}

func (f *fakeMountHost) Mount(_ context.Context, mounts []HostMount, target string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, "mount "+target)
	f.mounts[target] = mounts[0].Source
	return nil
}

func (f *fakeMountHost) Release(_ context.Context, directory string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	released := false
	for _, path := range slices.Sorted(maps.Keys(f.mounts)) {
		if path == directory || strings.HasPrefix(path, directory+"/") {
			delete(f.mounts, path)
			released = true
		}
	}
	if released {
		f.calls = append(f.calls, "release "+directory)
	}
	return nil
}

func (f *fakeMountHost) Mounted(path string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.mounts[path]
	return ok, nil
}

func (f *fakeMountHost) took() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.calls)
}

func imageMountsCreate(id string, images ...v1.ImageMount) Create {
	return Create{ID: id, Labels: map[string]string{LabelReplica: id}, Spec: v1.RuntimeSpec{
		ImageMounts: &v1.ImageMounts{Root: "/opt/fastploy/extensions", Images: images}}}
}

var (
	vector  = v1.ImageMount{Name: "vector", Image: vectorImage}
	postgis = v1.ImageMount{Name: "postgis", Image: postgisImage}
)

// Each image is mounted from its view under the container's own shared directory, which the container binds at the
// spec's root; removing the container unmounts the directory and removes the views.
func TestAContainersImagesAreMountedUnderItsDirectoryAndReleasedWithIt(t *testing.T) {
	ctx := context.Background()
	runtime, views, host := newFakeRuntime(), newFakeViews(), newFakeMountHost()
	mounted := newWithImageMounts(runtime, views, host, "/run/images")
	if err := mounted.Create(ctx, imageMountsCreate("r-a", vector, postgis)); err != nil {
		t.Fatal(err)
	}
	container, _ := runtime.container("r-a")
	want := []Mount{{Source: "/run/images/r-a", Destination: "/opt/fastploy/extensions", Images: true}}
	if !slices.Equal(container.create.Mounts, want) {
		t.Fatalf("mounts %+v", container.create.Mounts)
	}
	if got := strings.Join(host.took(), ", "); got != "share /run/images/r-a, mount /run/images/r-a/vector, "+
		"mount /run/images/r-a/postgis" {
		t.Fatalf("host %s", got)
	}
	if source := host.mounts["/run/images/r-a/vector"]; source != "/snapshots/fastploy-image/r-a/vector" {
		t.Fatalf("vector mounted from %s", source)
	}
	if err := mounted.Remove(ctx, "r-a"); err != nil {
		t.Fatal(err)
	}
	if len(host.mounts) != 0 || len(views.views) != 0 {
		t.Fatalf("left %v and %v", host.mounts, views.views)
	}
}

// An image added to a running container's spec is mounted into its directory, which the container sees at once; the
// images it has stay as they are, and a container removed meanwhile gets nothing, its new views removed.
func TestAnImageAddedLaterIsMountedIntoTheRunningContainer(t *testing.T) {
	ctx := context.Background()
	runtime, views, host := newFakeRuntime(), newFakeViews(), newFakeMountHost()
	mounted := newWithImageMounts(runtime, views, host, "/run/images")
	if err := mounted.Create(ctx, imageMountsCreate("r-a", vector)); err != nil {
		t.Fatal(err)
	}
	spec := imageMountsCreate("r-a", vector, postgis).Spec.ImageMounts
	if err := mounted.Ensure(ctx, "r-a", spec); err != nil {
		t.Fatal(err)
	}
	if err := mounted.Ensure(ctx, "r-a", spec); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(host.took(), ", "); got != "share /run/images/r-a, mount /run/images/r-a/vector, "+
		"mount /run/images/r-a/postgis" {
		t.Fatalf("host %s", got)
	}
	if runtime.count("create r-a") != 1 {
		t.Fatalf("the container was made again: %v", runtime.called())
	}
	if err := mounted.Remove(ctx, "r-a"); err != nil {
		t.Fatal(err)
	}
	if err := mounted.Ensure(ctx, "r-a", spec); err != nil {
		t.Fatal(err)
	}
	if len(host.mounts) != 0 || len(views.views) != 0 {
		t.Fatalf("a removed container got %v and %v", host.mounts, views.views)
	}
}

// After an Agent restart, the image mounts and views of containers that are gone are released before anything else,
// and those of a container that still runs stay.
func TestAnAgentRestartReleasesOnlyTheImageMountsOfContainersThatAreGone(t *testing.T) {
	ctx := context.Background()
	runtime, views, host := newFakeRuntime(), newFakeViews(), newFakeMountHost()
	runtime.adopt("r-a", map[string]string{LabelReplica: "r-a"}, TaskRunning)
	directory := t.TempDir()
	for _, id := range []string{"r-a", "r-gone"} {
		host.mounts[filepath.Join(directory, id)] = "shared"
		host.mounts[filepath.Join(directory, id, "vector")] = "/snapshots/" + id
		views.views[viewKey(id, "vector")] = vectorImage
	}
	views.views[viewKey("r-view-only", "postgis")] = postgisImage
	for _, id := range []string{"r-a", "r-gone"} {
		if err := os.MkdirAll(filepath.Join(directory, id), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	mounted := newWithImageMounts(runtime, views, host, directory)
	if err := mounted.Create(ctx, imageMountsCreate("r-b")); err != nil {
		t.Fatal(err)
	}
	if _, ok := host.mounts[filepath.Join(directory, "r-a", "vector")]; !ok {
		t.Fatalf("a running container lost its image: %v", host.mounts)
	}
	if _, ok := host.mounts[filepath.Join(directory, "r-gone")]; ok {
		t.Fatalf("a container that is gone kept its directory: %v", host.mounts)
	}
	if keys, _ := views.Views(ctx, imageViewPrefix); !slices.Equal(keys, []string{viewKey("r-a", "vector")}) {
		t.Fatalf("views %v", keys)
	}
}

// An image that cannot be pulled fails the container and releases what it made for it; an Agent without views refuses
// a container with image mounts and makes one without.
func TestAContainerWhoseImageFailsIsNotMade(t *testing.T) {
	ctx := context.Background()
	runtime, views, host := newFakeRuntime(), newFakeViews(), newFakeMountHost()
	views.fail = postgisImage
	mounted := newWithImageMounts(runtime, views, host, "/run/images")
	err := mounted.Create(ctx, imageMountsCreate("r-a", vector, postgis))
	if err == nil || !strings.Contains(err.Error(), "the image postgis") {
		t.Fatalf("error %v", err)
	}
	if _, made := runtime.container("r-a"); made {
		t.Fatal("the container was made")
	}
	if len(views.views) != 0 || len(host.mounts) != 0 {
		t.Fatalf("left %v and %v", views.views, host.mounts)
	}
	without := newWithImageMounts(runtime, nil, nil, "")
	if err := without.Create(ctx, imageMountsCreate("r-b", vector)); !errors.Is(err, errNoImageMounts) {
		t.Fatalf("error %v", err)
	}
	if err := without.Create(ctx, volumeCreate("r-c")); err != nil {
		t.Fatal(err)
	}
}

// The images a spec mounts are not part of its hash, so adding one never replaces the container; its root is.
func TestTheSpecHashLeavesTheMountedImagesOut(t *testing.T) {
	replica := testReplica("r-a")
	replica.Spec.ImageMounts = &v1.ImageMounts{Root: "/opt/fastploy/extensions", Images: []v1.ImageMount{vector}}
	more := replica
	more.Spec.ImageMounts = &v1.ImageMounts{Root: "/opt/fastploy/extensions", Images: []v1.ImageMount{vector, postgis}}
	if specHash(replica) != specHash(more) {
		t.Fatal("adding an image changed the hash")
	}
	if len(replica.Spec.ImageMounts.Images) != 1 {
		t.Fatal("hashing changed the spec")
	}
	moved := replica
	moved.Spec.ImageMounts = &v1.ImageMounts{Root: "/elsewhere", Images: []v1.ImageMount{vector}}
	without := replica
	without.Spec.ImageMounts = nil
	if specHash(moved) == specHash(replica) || specHash(without) == specHash(replica) {
		t.Fatal("the root is part of the hash")
	}
}

// A document refuses a bad root, a name that cannot name a directory or appears twice, an image not named by its
// digest, and an empty stop command.
func TestTheDocumentRefusesBadImageMounts(t *testing.T) {
	for name, spec := range map[string]func(*v1.RuntimeSpec){
		"is not an absolute, clean path": func(spec *v1.RuntimeSpec) {
			spec.ImageMounts = &v1.ImageMounts{Root: "/opt/../etc"}
		},
		"cannot name a directory": func(spec *v1.RuntimeSpec) {
			spec.ImageMounts = &v1.ImageMounts{Root: "/opt", Images: []v1.ImageMount{{Name: "../x", Image: vectorImage}}}
		},
		"appears twice": func(spec *v1.RuntimeSpec) {
			spec.ImageMounts = &v1.ImageMounts{Root: "/opt", Images: []v1.ImageMount{vector, vector}}
		},
		"is not named by its digest": func(spec *v1.RuntimeSpec) {
			spec.ImageMounts = &v1.ImageMounts{Root: "/opt",
				Images: []v1.ImageMount{{Name: "vector", Image: "ghcr.io/fastploy/postgres:18-vector"}}}
		},
		"its stop command is empty": func(spec *v1.RuntimeSpec) { spec.PreStop = &[]string{} },
	} {
		replica := testReplica("r-a")
		spec(&replica.Spec)
		err := Validate(v1.WorkloadsDesired{Replicas: []v1.Replica{replica}})
		if err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// A running Replica whose document adds an image gets it mounted into the same container, which keeps running.
func TestAReplicaGetsAnAddedImageWithoutARestart(t *testing.T) {
	fake, views, host := newFakeRuntime(), newFakeViews(), newFakeMountHost()
	r := newTestReconciler(t, fake)
	r.Views, r.MountHost, r.ImageMountsDirectory = views, host, "/run/images"
	runReconciler(t, r)
	replica := testReplica("r-a")
	replica.Spec.ImageMounts = &v1.ImageMounts{Root: "/opt/fastploy/extensions", Images: []v1.ImageMount{vector}}
	apply(t, r, "1", replica)
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	added := replica
	added.Spec.ImageMounts = &v1.ImageMounts{Root: "/opt/fastploy/extensions", Images: []v1.ImageMount{vector, postgis}}
	apply(t, r, "2", added)
	eventually(t, "postgis is mounted", func() bool {
		mounted, _ := host.Mounted("/run/images/r-a/postgis")
		return mounted
	})
	if fake.count("create r-a") != 1 || slices.Contains(fake.called(), "signal r-a SIGTERM") {
		t.Fatalf("the container was replaced: %v", fake.called())
	}
}

// A Replica's stop command runs in its container before its stop signal.
func TestTheStopCommandRunsBeforeTheStopSignal(t *testing.T) {
	fake := newFakeRuntime()
	var mu sync.Mutex
	var ran [][]string
	fake.exec = func(id string, process ExecProcess) (Process, error) {
		mu.Lock()
		ran = append(ran, process.Command)
		mu.Unlock()
		fake.mu.Lock()
		fake.record("exec %s %s", id, strings.Join(process.Command, " "))
		fake.mu.Unlock()
		done := make(chan struct{})
		close(done)
		return &fakeProcess{done: done}, nil
	}
	r := newTestReconciler(t, fake)
	runReconciler(t, r)
	replica := testReplica("r-a")
	replica.Spec.PreStop = &[]string{"psql", "-c", "CHECKPOINT"}
	apply(t, r, "1", replica)
	eventually(t, "it runs", func() bool { return phaseOf(r, "r-a") == v1.PhaseRunning })
	apply(t, r, "2")
	eventually(t, "it is gone", func() bool { _, ok := fake.container("r-a"); return !ok })
	calls := strings.Join(fake.called(), "\n")
	if !strings.Contains(calls, "exec r-a psql -c CHECKPOINT\nsignal r-a SIGTERM") {
		t.Fatalf("calls:\n%s", calls)
	}
}
