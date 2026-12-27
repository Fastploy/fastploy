package runtime

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// fakeImageStore is containerd's images and containers; removing an image frees its bytes on the root.
type fakeImageStore struct {
	images     []Image
	sizes      map[string]int64
	containers map[string]string
	failing    map[string]bool
	removed    []string
	free       int64
}

func (s *fakeImageStore) Images(context.Context) ([]Image, error) { return slices.Clone(s.images), nil }

func (s *fakeImageStore) ContainerImages(context.Context) (map[string]string, error) {
	if s.containers == nil {
		return nil, errors.New("containerd does not answer")
	}
	return s.containers, nil
}

func (s *fakeImageStore) RemoveImage(_ context.Context, name string) error {
	if s.failing[name] {
		return errors.New("in use by a lease")
	}
	s.removed = append(s.removed, name)
	s.free += s.sizes[name]
	return nil
}

var housekeepingNow = time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)

func pulled(name string, hoursAgo int) Image {
	return Image{Name: name, Created: housekeepingNow.Add(-time.Duration(hoursAgo) * time.Hour)}
}

func imageReplica(id, image string) v1.Replica {
	replica := testReplica(id)
	replica.Spec.Image = image
	return replica
}

// A 100 GiB root keeps a 10 GiB reserve: collection starts under 15 GiB free and stops at 20 GiB.
func housekeeping(store *fakeImageStore, logs string, replicas ...v1.Replica) Housekeeping {
	return Housekeeping{Store: store, Logs: Logs{Directory: logs},
		Desired: func() ([]v1.Replica, bool) { return replicas, true },
		Root: func() (int64, int64, error) {
			return store.free, volumes.Reserve(100*volumes.GiB, false), nil
		},
		Now: func() time.Time { return housekeepingNow }}
}

func TestTheThresholdsFollowTheReserve(t *testing.T) {
	for _, c := range []struct {
		root        int64
		builds      bool
		start, stop int64
	}{
		{root: 60 * volumes.GiB, start: 15 * volumes.GiB, stop: 20 * volumes.GiB},
		{root: 400 * volumes.GiB, start: 60 * volumes.GiB, stop: 80 * volumes.GiB},
		{root: 400 * volumes.GiB, builds: true, start: 120 * volumes.GiB, stop: 160 * volumes.GiB},
	} {
		start, stop := collectThresholds(volumes.Reserve(c.root, c.builds))
		if start != c.start || stop != c.stop {
			t.Errorf("root %s, builds %t: start %s, stop %s", volumes.Gibs(c.root), c.builds, volumes.Gibs(start),
				volumes.Gibs(stop))
		}
	}
}

func TestUnusedImagesAreThoseNoContainerReplicaOrImageMountUsesOldestFirst(t *testing.T) {
	images := []Image{pulled("new", 1), pulled("running", 50), pulled("old", 40), pulled("desired", 60),
		pulled("older", 45), pulled("extension", 70)}
	database := imageReplica("r2", "desired")
	database.Spec.ImageMounts = &v1.ImageMounts{Root: "/opt/fastploy/extensions",
		Images: []v1.ImageMount{{Name: "vector", Image: "extension"}}}
	unused := unusedImages(images, map[string]string{"c1": "running", "c2": ""},
		[]v1.Replica{imageReplica("r1", "desired"), database})
	var names []string
	for _, image := range unused {
		names = append(names, image.Name)
	}
	if !slices.Equal(names, []string{"older", "old", "new"}) {
		t.Fatalf("unused %v", names)
	}
}

func TestImagesAreKeptWhileTheRootHasRoom(t *testing.T) {
	store := &fakeImageStore{images: []Image{pulled("unused", 100)}, containers: map[string]string{},
		free: 16 * volumes.GiB}
	housekeeping(store, t.TempDir()).Pass(context.Background())
	if len(store.removed) != 0 {
		t.Fatalf("removed %v above the threshold", store.removed)
	}
}

func TestUnusedImagesAreRemovedOldestFirstUntilTheRootHasRoomAgain(t *testing.T) {
	store := &fakeImageStore{
		images: []Image{pulled("a", 10), pulled("b", 30), pulled("c", 20), pulled("used", 40), pulled("stuck", 50),
			pulled("desired", 60)},
		sizes:      map[string]int64{"a": 3 * volumes.GiB, "b": 3 * volumes.GiB, "c": 3 * volumes.GiB},
		containers: map[string]string{"stopped": "used"},
		failing:    map[string]bool{"stuck": true},
		free:       14 * volumes.GiB,
	}
	housekeeping(store, t.TempDir(), imageReplica("r1", "desired")).Pass(context.Background())
	// 14 GiB free: "stuck" fails, "b" makes 17 GiB, still under 20, "c" makes 20 GiB and it stops before "a".
	if !slices.Equal(store.removed, []string{"b", "c"}) || store.free != 20*volumes.GiB {
		t.Fatalf("removed %v, %s free", store.removed, volumes.Gibs(store.free))
	}
}

func TestNothingIsCollectedBeforeADocumentIsKnownOrWhileContainerdIsAway(t *testing.T) {
	logs := t.TempDir()
	oldLogs(t, logs, "gone", 48*time.Hour)
	store := &fakeImageStore{images: []Image{pulled("unused", 100)}, containers: map[string]string{}}
	before := housekeeping(store, logs)
	before.Desired = func() ([]v1.Replica, bool) { return nil, false }
	before.Pass(context.Background())
	away := housekeeping(&fakeImageStore{images: store.images}, logs)
	away.Pass(context.Background())
	if len(store.removed) != 0 || !exists(filepath.Join(logs, "gone")) {
		t.Fatalf("removed %v", store.removed)
	}
}

func TestTheLogsOfContainersThatAreGoneAreRemovedADayAfterTheirLastWrite(t *testing.T) {
	logs := t.TempDir()
	oldLogs(t, logs, "gone", 25*time.Hour)
	oldLogs(t, logs, "gone-recently", 23*time.Hour)
	oldLogs(t, logs, "stopped-container", 48*time.Hour)
	oldLogs(t, logs, "desired", 48*time.Hour)
	// A directory whose last file was written recently is kept even though the directory itself is old.
	oldLogs(t, logs, "written-recently", 48*time.Hour)
	recent := filepath.Join(logs, "written-recently", currentLog)
	at := housekeepingNow.Add(-time.Hour)
	if err := os.Chtimes(recent, at, at); err != nil {
		t.Fatal(err)
	}
	store := &fakeImageStore{containers: map[string]string{"stopped-container": testImage}, free: 50 * volumes.GiB}
	housekeeping(store, logs, testReplica("desired")).Pass(context.Background())
	for id, want := range map[string]bool{"gone": false, "gone-recently": true, "stopped-container": true,
		"desired": true, "written-recently": true} {
		if got := exists(filepath.Join(logs, id)); got != want {
			t.Errorf("%s kept %t, want %t", id, got, want)
		}
	}
}

// oldLogs makes a container's log directory with a current.log, both last written age before housekeepingNow.
func oldLogs(t *testing.T, directory, id string, age time.Duration) {
	t.Helper()
	dir := filepath.Join(directory, id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, currentLog)
	if err := os.WriteFile(file, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	at := housekeepingNow.Add(-age)
	for _, path := range []string{file, dir} {
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
	}
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func TestDesiredIsTheAppliedDocumentsReplicas(t *testing.T) {
	r := newTestReconciler(t, newFakeRuntime())
	if replicas, known := r.Desired(); known || replicas != nil {
		t.Fatalf("before a document: %v, %t", replicas, known)
	}
	apply(t, r, "1", testReplica("r1"), testReplica("r2"))
	replicas, known := r.Desired()
	if !known || len(replicas) != 2 || replicas[0].ID != "r1" || replicas[1].ID != "r2" {
		t.Fatalf("after a document: %v, %t", replicas, known)
	}
}
