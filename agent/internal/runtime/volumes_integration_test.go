//go:build integration && linux

package runtime

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

// storeVolumes stages the image store's volumes, as agent/internal/volumes.Images does on a Server.
type storeVolumes struct{ store *image.Store }

func (s storeVolumes) Stage(ctx context.Context, volume string, owner *v1.ContainerUser) (string, error) {
	var imageOwner *image.Owner
	if owner != nil {
		imageOwner = &image.Owner{UID: owner.UID, GID: owner.GID}
	}
	return s.store.Stage(ctx, volume, imageOwner)
}

func (s storeVolumes) StageSnapshot(ctx context.Context, snapshot string) (string, error) {
	return s.store.StageSnapshot(ctx, snapshot)
}

func (s storeVolumes) Unstage(ctx context.Context, volume string) error {
	return s.store.Unstage(ctx, volume)
}

func (s storeVolumes) Staged(context.Context) ([]string, error) { return s.store.Staged() }

func (storeVolumes) Opened() <-chan struct{} { return nil }

func mustRun(t *testing.T, name string, args ...string) string {
	t.Helper()
	output, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		t.Fatalf("%s %v: %v: %s", name, args, err, output)
	}
	return string(output)
}

// volumeStore makes a small volume filesystem (XFS with reflink on a loop file) and an image store on it, removed
// with every mount and loop device after the test.
func volumeStore(t *testing.T) *image.Store {
	t.Helper()
	directory, err := os.MkdirTemp("/var/tmp", "fastploy-runtime-volumes-")
	if err != nil {
		t.Fatal(err)
	}
	file, root, staging := filepath.Join(directory, "volumes.img"), filepath.Join(directory, "volumes"),
		filepath.Join(directory, "staging")
	mustRun(t, "truncate", "-s", "8G", file)
	loop := strings.TrimSpace(mustRun(t, "losetup", "--direct-io=on", "--sector-size", "4096", "--find", "--show", file))
	mustRun(t, "mkfs.xfs", "-q", "-f", "-m", "crc=1,reflink=1", loop)
	for _, path := range []string{root, staging} {
		if err := os.Mkdir(path, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	mustRun(t, "mount", "-o", "noatime,inode64", loop, root)
	store, err := image.Open(image.Config{Root: root, Staging: staging})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx := context.Background()
		staged, _ := store.Staged()
		for _, volume := range staged {
			t.Errorf("left staged: %s", volume)
			_ = store.Unstage(ctx, volume)
		}
		_ = exec.Command("umount", root).Run()
		_ = exec.Command("losetup", "--detach", loop).Run()
		_ = os.RemoveAll(directory)
	})
	return store
}

func lines(t *testing.T, path string) []string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	return strings.Fields(string(data))
}

// A volume's data survives a container restart, an Agent restart (which unmounts nothing in use and restarts no
// container) and what a reboot leaves (no task, no mount, no loop device); the container's user owns a new volume's
// root; an empty volume bound over a path of the image hides the image's files rather than receiving a copy; and the
// last container's removal unmounts its volumes.
func TestAVolumesDataOutlivesRestartsOfTheContainerTheAgentAndTheServer(t *testing.T) {
	ctx := context.Background()
	store := volumeStore(t)
	for _, volume := range []string{"vol-it", "vol-empty"} {
		if _, err := store.CreateVolume(ctx, volume, image.Size{}, image.Source{}, image.Format{}); err != nil {
			t.Fatal(err)
		}
	}
	replica := shellReplica("it-volume", "echo run >> /data/runs && ls -A /var | wc -l > /data/var-entries && "+
		"sync && trap 'exit 0' TERM; while true; do sleep 1; done")
	replica.Spec.User = &v1.ContainerUser{UID: 1000, GID: 1000}
	replica.Spec.Volumes = []v1.VolumeMount{{Volume: "vol-it", Path: "/data"}, {Volume: "vol-empty", Path: "/var"}}
	documents := Store{Directory: t.TempDir()}
	start := func() (*Reconciler, context.CancelFunc) {
		r := realReconciler(t, documents)
		r.Volumes = storeVolumes{store}
		return r, runReconciler(t, r)
	}
	first, stopFirst := start()
	apply(t, first, "1", replica)
	within(t, 2*time.Minute, "it runs", func() bool { return phaseOf(first, "it-volume") == v1.PhaseRunning })
	path, err := store.Stage(ctx, "vol-it", nil)
	if err != nil {
		t.Fatal(err)
	}
	runs := filepath.Join(path, "runs")
	within(t, 30*time.Second, "the first run's line", func() bool { return len(lines(t, runs)) == 1 })
	if uid, err := image.OwnerUID(path); err != nil || uid != 1000 {
		t.Fatalf("the volume's root belongs to %d (%v), not the container's user", uid, err)
	}
	if entries := lines(t, filepath.Join(path, "var-entries")); !slices.Equal(entries, []string{"0"}) {
		t.Fatalf("an empty volume over the image's /var holds %v entries", entries)
	}

	// The container restarts.
	if err := integrationRuntime.Signal(ctx, "it-volume", syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	within(t, time.Minute, "the second run's line", func() bool { return len(lines(t, runs)) == 2 })
	within(t, time.Minute, "it runs again", func() bool { return phaseOf(first, "it-volume") == v1.PhaseRunning })

	// The Agent restarts: nothing is unmounted and the container keeps its process.
	before := pidOf(t, "it-volume")
	stopFirst()
	second, stopSecond := start()
	within(t, 30*time.Second, "it is adopted", func() bool { return phaseOf(second, "it-volume") == v1.PhaseRunning })
	// For longer than the backoff a restart would come after.
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); <-ticker.C {
		if after := pidOf(t, "it-volume"); after != before {
			t.Fatalf("the Agent's restart restarted the container: pid %d then %d", before, after)
		}
	}
	if staged, err := store.Staged(); err != nil || !slices.Equal(staged, []string{"vol-empty", "vol-it"}) {
		t.Fatalf("staged %v, %v after the Agent's restart", staged, err)
	}
	if got := lines(t, runs); len(got) != 2 {
		t.Fatalf("runs %v", got)
	}

	// What a reboot leaves: the Agent and the task gone, nothing mounted, no loop device.
	stopSecond()
	if err := integrationRuntime.Signal(ctx, "it-volume", syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	within(t, 30*time.Second, "the task ends", func() bool {
		containers, _ := integrationRuntime.List(ctx)
		return len(containers) == 1 && containers[0].Task == TaskStopped
	})
	for _, volume := range []string{"vol-it", "vol-empty"} {
		if err := store.Unstage(ctx, volume); err != nil {
			t.Fatal(err)
		}
	}
	third, _ := start()
	within(t, time.Minute, "it runs after the reboot", func() bool {
		return phaseOf(third, "it-volume") == v1.PhaseRunning
	})
	path, err = store.Stage(ctx, "vol-it", nil)
	if err != nil {
		t.Fatal(err)
	}
	within(t, 30*time.Second, "the third run's line", func() bool {
		return len(lines(t, filepath.Join(path, "runs"))) == 3
	})

	apply(t, third, "2")
	within(t, 30*time.Second, "its volumes are unmounted", func() bool {
		staged, _ := store.Staged()
		return len(staged) == 0
	})
}
