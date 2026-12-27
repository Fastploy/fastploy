//go:build integration && linux

// These tests need root, loop devices, XFS with reflink, systemd and xfsprogs, so they run
// in a throwaway Incus guest on the test bed (the go-integration job). Each builds its own volume filesystem on a
// sparse file and leaves no mount, loop device or file behind.
package image

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// volumeFilesystem builds the volume filesystem in miniature: a sparse file on a loop device with direct I/O
// and 4096-byte sectors, XFS with reflink=1, mounted noatime,inode64. Cleanup unmounts and detaches everything on
// it, innermost first, then the filesystem itself.
func volumeFilesystem(t *testing.T, size string) string {
	t.Helper()
	for _, tool := range []string{"losetup", "mkfs.xfs", "xfs_io", "xfs_repair", "systemd-run", "fsfreeze"} {
		if _, err := run(context.Background(), "sh", "-c", "command -v "+tool); err != nil {
			t.Fatalf("%s is missing: these tests need util-linux, xfsprogs and systemd (apt-get install xfsprogs)", tool)
		}
	}
	// On the root filesystem, as on a Server: /tmp is a tmpfs in Ubuntu 26.04, where the image's blocks
	// would count against the guest's memory limit.
	directory, err := os.MkdirTemp("/var/tmp", "fastploy-images-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(directory) })
	file, root := filepath.Join(directory, "volumes.img"), filepath.Join(directory, "volumes")
	mustRun(t, "truncate", "-s", size, file)
	outer := strings.TrimSpace(mustRun(t, "losetup", "--direct-io=on", "--sector-size", "4096", "--find", "--show", file))
	t.Cleanup(func() { releaseFilesystem(t, root, outer) })
	mustRun(t, "mkfs.xfs", "-q", "-f", "-m", "crc=1,reflink=1", "-L", "fastploy-vol", outer)
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	mustRun(t, "mount", "-o", "noatime,inode64", outer, root)
	return root
}

func releaseFilesystem(t *testing.T, root, outer string) {
	ctx := context.Background()
	identity, err := identityOf(root)
	if err != nil {
		t.Errorf("the volume filesystem: %v", err)
	}
	loops, err := listLoops(ctx)
	if err != nil {
		t.Errorf("listing loop devices: %v", err)
	}
	mounts, err := readMounts()
	if err != nil {
		t.Errorf("reading mounts: %v", err)
	}
	for _, loop := range loops {
		if identity.device == "" || loop.BackingDevice != identity.device {
			continue
		}
		points := mountsOf(mounts, loop.Device)
		slices.Reverse(points)
		for _, point := range points {
			t.Errorf("left mounted: %s", point)
			_, _ = run(ctx, "umount", point)
		}
		t.Errorf("left attached: %s", loop.Name)
		_, _ = run(ctx, "losetup", "--detach", loop.Name)
	}
	if _, err := run(ctx, "umount", root); err != nil {
		t.Errorf("unmounting the volume filesystem: %v", err)
	}
	if _, err := run(ctx, "losetup", "--detach", outer); err != nil {
		t.Errorf("detaching the volume filesystem: %v", err)
	}
}

func mustRun(t *testing.T, name string, args ...string) string {
	t.Helper()
	output, err := run(context.Background(), name, args...)
	if err != nil {
		t.Fatal(err)
	}
	return string(output)
}

// mountVolume attaches a volume's image to a loop device and mounts its XFS, as a container's mount does; the returned
// function unmounts and detaches it.
func mountVolume(t *testing.T, store *Store, volume string) (string, func()) {
	t.Helper()
	target := filepath.Join(t.TempDir(), volume)
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatal(err)
	}
	loop := strings.TrimSpace(mustRun(t, "losetup", "--direct-io=on", "--sector-size", "4096", "--find", "--show",
		store.files.volumeImage(volume)))
	// nouuid: a clone has its source's UUID, and both mount on this Server.
	mustRun(t, "mount", "-o", "noatime,nouuid", loop, target)
	return target, func() {
		mustRun(t, "umount", target)
		detach(t, loop)
	}
}

// detach detaches a loop device the test attached and waits until the kernel has let go of it, as the store does.
func detach(t *testing.T, device string) {
	t.Helper()
	loops, err := listLoops(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, loop := range loops {
		if loop.Name == device {
			if err := detachLoop(context.Background(), loop); err != nil {
				t.Fatal(err)
			}
		}
	}
}

// checksum streams a file through SHA-256: a guest's memory limit counts what a test holds.
func checksum(t *testing.T, path string) [sha256.Size]byte {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		t.Fatal(err)
	}
	return [sha256.Size]byte(hash.Sum(nil))
}

// A copy that takes a volume's place is promised that volume's room, not its own beside it, and is refused once the
// data it may write again has no free blocks.
func TestACopyThatReplacesAVolumeTakesItsRoom(t *testing.T) {
	ctx := context.Background()
	store, err := Open(Config{Root: volumeFilesystem(t, "8G"), ThawTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateVolume(ctx, "vol-database", Size{Required: 5 * gib}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	staging, unmount := mountVolume(t, store, "vol-database")
	data := filepath.Join(staging, "data")
	mustRun(t, "dd", "if=/dev/urandom", "of="+data, "bs=1M", "count=256", "status=none")
	want := checksum(t, data)
	unmount()
	if _, err := store.CreateSnapshot(ctx, "snapshot-0", "vol-database"); err != nil {
		t.Fatal(err)
	}
	beside := Source{Snapshot: "snapshot-0"}
	if _, err := store.CreateVolume(ctx, "vol-beside", Size{}, beside, Format{}); !errors.Is(err, ErrNoRoom) {
		t.Fatalf("made a copy beside the volume without the room: %v", err)
	}
	inPlace := Source{Snapshot: "snapshot-0", Replaces: "vol-database"}
	if _, err := store.CreateVolume(ctx, "vol-larger", Size{Required: 9 * gib}, inPlace, Format{}); !errors.Is(err, ErrNoRoom) {
		t.Fatalf("made a copy larger than the filesystem: %v", err)
	}
	before, err := store.Available()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateVolume(ctx, "vol-updated", Size{}, inPlace, Format{}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateVolume(ctx, "vol-second", Size{}, inPlace, Format{}); !errors.Is(err, ErrNoRoom) {
		t.Fatalf("made a second copy in one volume's room: %v", err)
	}
	copied, unmountCopy := mountVolume(t, store, "vol-updated")
	if got := checksum(t, filepath.Join(copied, "data")); got != want {
		t.Error("the copy does not hold the volume's data")
	}
	unmountCopy()
	// What the other volumes are promised is the same before, during and after.
	if available, err := store.Available(); err != nil || available != before {
		t.Errorf("available %d beside the copy, %v; want %d", available, err, before)
	}
	if err := store.DeleteVolume(ctx, "vol-database"); err != nil {
		t.Fatal(err)
	}
	if available, err := store.Available(); err != nil || available != before {
		t.Errorf("available %d once the volume is gone, %v; want %d", available, err, before)
	}
	// Its volume gone, the copy asks for its own room.
	if _, err := store.CreateVolume(ctx, "vol-late", Size{}, inPlace, Format{}); !errors.Is(err, ErrNoRoom) {
		t.Errorf("made a copy for a volume that is gone without the room: %v", err)
	}

	_, free, err := filesystemSpace(store.config.Root)
	if err != nil {
		t.Fatal(err)
	}
	mustRun(t, "fallocate", "-l", strconv.FormatInt(free-128*mib, 10), filepath.Join(store.config.Root, "filler"))
	other := Source{Snapshot: "snapshot-0", Replaces: "vol-updated"}
	if _, err := store.CreateVolume(ctx, "vol-again", Size{}, other, Format{}); !errors.Is(err, ErrNoRoom) ||
		!strings.Contains(err.Error(), "a copy of a Volume that holds") {
		t.Errorf("made a copy its data could not be written in: %v", err)
	}
}

// A snapshot of a mounted volume holds what was written before it, its clones mount beside the source and grow,
// snapshots under a running writer are clean filesystems, and a mounted volume is never deleted.
func TestSnapshotsAndClones(t *testing.T) {
	ctx := context.Background()
	store, err := Open(Config{Root: volumeFilesystem(t, "24G"), ThawTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateVolume(ctx, "vol-source", Size{Required: 4 * gib}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	if again, err := store.CreateVolume(ctx, "vol-source", Size{Required: 4 * gib}, Source{}, Format{}); err != nil ||
		again.SizeBytes != 4*gib {
		t.Fatalf("asked again: %+v, %v", again, err)
	}
	if _, err := store.CreateVolume(ctx, "vol-source", Size{Required: 5 * gib}, Source{}, Format{}); !errors.Is(err, ErrExists) {
		t.Fatalf("another size under the same name: %v", err)
	}
	staging, unmount := mountVolume(t, store, "vol-source")
	data := filepath.Join(staging, "data")
	mustRun(t, "dd", "if=/dev/urandom", "of="+data, "bs=1M", "count=256", "status=none")
	want := checksum(t, data)
	start := time.Now()
	if _, err := store.CreateSnapshot(ctx, "snapshot-0", "vol-source"); err != nil {
		t.Fatal(err)
	}
	t.Logf("TIMING snapshot of a mounted 4 GiB volume: %d ms", time.Since(start).Milliseconds())
	if output, err := run(ctx, "systemctl", "list-units", "--all", "--no-legend", "fastploy-thaw-*",
		"fastploy-frozen-*"); err != nil ||
		strings.TrimSpace(string(output)) != "" {
		t.Errorf("thaw units left after the snapshot: %q, %v", output, err)
	}
	if err := store.DeleteVolume(ctx, "vol-source"); !errors.Is(err, ErrInUse) {
		t.Fatalf("deleted a mounted volume: %v", err)
	}

	if _, err := store.CreateVolume(ctx, "vol-restored", Size{Required: 6 * gib}, Source{Snapshot: "snapshot-0"}, Format{}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateVolume(ctx, "vol-cloned", Size{}, Source{Volume: "vol-source"}, Format{}); err != nil {
		t.Fatal(err)
	}
	for _, volume := range []string{"vol-restored", "vol-cloned"} {
		cloneStaging, cloneUnmount := mountVolume(t, store, volume)
		if got := checksum(t, filepath.Join(cloneStaging, "data")); got != want {
			t.Errorf("%s does not hold the data written before the copy", volume)
		}
		cloneUnmount()
	}

	// Snapshots under a writer that never pauses: each must be a filesystem that checks clean.
	var stop atomic.Bool
	writerDone := make(chan error, 1)
	go func() {
		chunk := bytes.Repeat([]byte("fastploy"), 128*1024)
		for i := 0; !stop.Load(); i++ {
			if err := os.WriteFile(filepath.Join(staging, fmt.Sprintf("load-%d", i%64)), chunk, 0o600); err != nil {
				writerDone <- err
				return
			}
		}
		writerDone <- nil
	}()
	var underLoad []string
	for i := range 3 {
		time.Sleep(300 * time.Millisecond)
		name := fmt.Sprintf("snapshot-load-%d", i)
		if _, err := store.CreateSnapshot(ctx, name, "vol-source"); err != nil {
			t.Fatal(err)
		}
		underLoad = append(underLoad, name)
	}
	stop.Store(true)
	if err := <-writerDone; err != nil {
		t.Fatalf("the writer failed during the snapshots: %v", err)
	}
	for _, snapshot := range underLoad {
		// xfs_repair -n refuses a dirty log, so the copy is first mounted once, which replays it.
		if _, err := store.CreateVolume(ctx, "vol-"+snapshot, Size{}, Source{Snapshot: snapshot}, Format{}); err != nil {
			t.Fatal(err)
		}
		_, replay := mountVolume(t, store, "vol-"+snapshot)
		replay()
		if output, err := run(ctx, "xfs_repair", "-f", "-n", store.files.volumeImage("vol-"+snapshot)); err != nil {
			t.Errorf("snapshot %s is not a clean filesystem: %v\n%s", snapshot, err, output)
		}
		if err := store.DeleteVolume(ctx, "vol-"+snapshot); err != nil {
			t.Error(err)
		}
	}
	if snapshots, err := store.Snapshots("vol-source"); err != nil || len(snapshots) != 1+len(underLoad) {
		t.Errorf("snapshots %v, %v", snapshots, err)
	}

	unmount()
	if grown, err := store.GrowVolume("vol-source", 8*gib); err != nil || grown.SizeBytes != 8*gib {
		t.Errorf("grown %+v, %v", grown, err)
	}
	for _, volume := range []string{"vol-source", "vol-restored", "vol-cloned"} {
		if err := store.DeleteVolume(ctx, volume); err != nil {
			t.Error(err)
		}
	}
	for _, snapshot := range append(underLoad, "snapshot-0") {
		if err := store.DeleteSnapshot(ctx, snapshot); err != nil {
			t.Error(err)
		}
	}
	left, _ := os.ReadDir(filepath.Join(store.files.root, "v"))
	leftSnapshots, _ := os.ReadDir(filepath.Join(store.files.root, "s"))
	if len(left)+len(leftSnapshots) > 0 {
		t.Errorf("files left: %v %v", left, leftSnapshots)
	}
}
