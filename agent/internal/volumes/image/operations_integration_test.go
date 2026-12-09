//go:build integration && linux

package image

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func stagingStore(t *testing.T) *Store {
	t.Helper()
	store, err := Open(Config{Root: volumeFilesystem(t, "16G"), Staging: t.TempDir(), ExtentSizeHint: 1 << 20})
	if err != nil {
		t.Fatal(err)
	}
	return store
}

// A volume is made with its owner and its extent size hint, staged, written, grown online while a writer keeps
// writing and syncing, unstaged, and deleted; a staged volume is never deleted.
func TestAVolumeLivesThroughCreateStageGrowAndDelete(t *testing.T) {
	ctx := context.Background()
	store := stagingStore(t)
	volume, err := store.CreateVolume(ctx, "vol-app", Size{Required: 1 << 30}, Source{},
		Format{Owner: &Owner{UID: 999, GID: 998}, ExtentSizeHint: 4 << 20})
	if err != nil {
		t.Fatal(err)
	}
	if volume.SizeBytes != 1<<30 {
		t.Fatalf("size %d", volume.SizeBytes)
	}
	if hint := mustRun(t, "xfs_io", "-c", "extsize", store.files.volumeImage("vol-app")); !strings.Contains(hint,
		"[4194304]") {
		t.Errorf("extent size hint %q", hint)
	}
	path, err := store.Stage(ctx, "vol-app", nil)
	if err != nil {
		t.Fatal(err)
	}
	if again, err := store.Stage(ctx, "vol-app", nil); err != nil || again != path {
		t.Fatalf("staged again at %s, %v", again, err)
	}
	if uid, gid, err := ownerOf(path); err != nil || uid != 999 || gid != 998 {
		t.Fatalf("root owned by %d:%d, %v", uid, gid, err)
	}
	if mounts := mountAt(t, ownMounts(t), path); !strings.Contains(mounts, "noatime") ||
		!strings.Contains(mounts, "nouuid") {
		t.Errorf("mount options %q", mounts)
	}
	if err := store.DeleteVolume(ctx, "vol-app"); !errors.Is(err, ErrInUse) {
		t.Fatalf("deleted a staged volume: %v", err)
	}

	// The writer appends and syncs while the volume grows under it, up to 600 MiB, which the first GiB holds.
	var written atomic.Int64
	stop, started := make(chan struct{}), make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	writerErr := make(chan error, 1)
	go func() {
		defer wg.Done()
		writerErr <- appendSynced(filepath.Join(path, "data"), &written, started, stop)
	}()
	<-started
	grown, err := store.ResizeVolume(ctx, "vol-app", 3<<30)
	if err != nil {
		t.Fatal(err)
	}
	close(stop)
	wg.Wait()
	if err := <-writerErr; err != nil {
		t.Fatalf("the writer failed during the growth: %v", err)
	}
	if grown.SizeBytes != 3<<30 {
		t.Fatalf("grown to %d", grown.SizeBytes)
	}
	if size := filesystemBytes(t, path); size < 2<<30 {
		t.Fatalf("the mounted filesystem has %d bytes after the growth", size)
	}
	usage, err := store.Usage(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(usage.Volumes) != 1 || usage.Volumes[0].Name != "vol-app" || !usage.Volumes[0].Mounted ||
		usage.Volumes[0].SizeBytes != 3<<30 || usage.Volumes[0].AllocatedBytes < written.Load() {
		t.Fatalf("usage %+v after %d bytes", usage, written.Load())
	}
	if err := store.Unstage(ctx, "vol-app"); err != nil {
		t.Fatal(err)
	}
	if err := store.Unstage(ctx, "vol-app"); err != nil {
		t.Fatalf("unstaging twice: %v", err)
	}
	if staged, err := store.Staged(); err != nil || len(staged) != 0 {
		t.Fatalf("staged %v, %v", staged, err)
	}
	// A growth while nothing is attached reaches the filesystem at the next stage.
	if _, err := store.ResizeVolume(ctx, "vol-app", 4<<30); err != nil {
		t.Fatal(err)
	}
	path, err = store.Stage(ctx, "vol-app", nil)
	if err != nil {
		t.Fatal(err)
	}
	if size := filesystemBytes(t, path); size < 3<<30 {
		t.Fatalf("the filesystem has %d bytes after an offline growth", size)
	}
	if info, err := os.Stat(filepath.Join(path, "data")); err != nil || info.Size() != written.Load() {
		t.Fatalf("data %v, %v, want %d bytes", info, err, written.Load())
	}
	if err := store.Unstage(ctx, "vol-app"); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteVolume(ctx, "vol-app"); err != nil {
		t.Fatal(err)
	}
	if usage, err := store.Usage(ctx); err != nil || len(usage.Volumes) != 0 {
		t.Fatalf("usage %+v, %v", usage, err)
	}
}

// Staging gives an empty root owned by root to the container's user, and leaves one that holds files alone.
func TestStagingAdoptsOnlyAnEmptyRoot(t *testing.T) {
	ctx := context.Background()
	store := stagingStore(t)
	for _, name := range []string{"vol-empty", "vol-used"} {
		if _, err := store.CreateVolume(ctx, name, Size{}, Source{}, Format{}); err != nil {
			t.Fatal(err)
		}
	}
	path, err := store.Stage(ctx, "vol-used", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "kept"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if path, err = store.Stage(ctx, "vol-used", &Owner{UID: 70, GID: 70}); err != nil {
		t.Fatal(err)
	}
	if uid, _, _ := ownerOf(path); uid != 0 {
		t.Fatalf("a used root became %d's", uid)
	}
	empty, err := store.Stage(ctx, "vol-empty", &Owner{UID: 70, GID: 70})
	if err != nil {
		t.Fatal(err)
	}
	if uid, gid, _ := ownerOf(empty); uid != 70 || gid != 70 {
		t.Fatalf("an empty root is %d:%d", uid, gid)
	}
	if staged, err := store.Staged(); err != nil || strings.Join(staged, ",") != "vol-empty,vol-used" {
		t.Fatalf("staged %v, %v", staged, err)
	}
	for _, name := range []string{"vol-empty", "vol-used"} {
		if err := store.Unstage(ctx, name); err != nil {
			t.Fatal(err)
		}
	}
}

// An image the control plane does not know moves to orphan/ with its data, is reported there, still counts against
// the filesystem, and is never deleted; a staged one is refused.
func TestQuarantineKeepsTheImage(t *testing.T) {
	ctx := context.Background()
	store := stagingStore(t)
	if _, err := store.CreateVolume(ctx, "vol-unknown", Size{Required: 512 << 20}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	path, err := store.Stage(ctx, "vol-unknown", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "newer-data"), []byte("kept"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Quarantine(ctx, "vol-unknown"); !errors.Is(err, ErrInUse) {
		t.Fatalf("quarantined a staged volume: %v", err)
	}
	if err := store.Unstage(ctx, "vol-unknown"); err != nil {
		t.Fatal(err)
	}
	available, err := store.Available()
	if err != nil {
		t.Fatal(err)
	}
	orphan, err := store.Quarantine(ctx, "vol-unknown")
	if err != nil {
		t.Fatal(err)
	}
	if orphan.Name != "vol-unknown" || orphan.SizeBytes != 512<<20 || orphan.QuarantinedAt.IsZero() {
		t.Fatalf("orphan %+v", orphan)
	}
	if after, err := store.Available(); err != nil || after != available {
		t.Fatalf("available %d, then %d (%v): an orphan still holds its space", available, after, err)
	}
	if _, err := store.Quarantine(ctx, "vol-unknown"); err != nil {
		t.Fatalf("a second quarantine: %v", err)
	}
	usage, err := store.Usage(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(usage.Volumes) != 0 || len(usage.Orphans) != 1 || usage.Orphans[0].Name != "vol-unknown" {
		t.Fatalf("usage %+v", usage)
	}
	// The same name quarantined again keeps the first orphan.
	if _, err := store.CreateVolume(ctx, "vol-unknown", Size{}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	second, err := store.Quarantine(ctx, "vol-unknown")
	if err != nil || second.Name == "vol-unknown" || !strings.HasPrefix(second.Name, "vol-unknown.") {
		t.Fatalf("second orphan %+v, %v", second, err)
	}
	loop := strings.TrimSpace(mustRun(t, "losetup", "--find", "--show", "--read-only",
		store.files.orphanImage("vol-unknown")))
	defer detach(t, loop)
	target := t.TempDir()
	mustRun(t, "mount", "-o", "ro,nouuid", loop, target)
	defer mustRun(t, "umount", target)
	if data, err := os.ReadFile(filepath.Join(target, "newer-data")); err != nil || string(data) != "kept" {
		t.Fatalf("the orphan's data %q, %v", data, err)
	}
}

// appendSynced appends and fsyncs 1 MiB blocks to path until stop closes or 600 MiB are written, counting them in
// written and closing started after the first 100 MiB.
func appendSynced(path string, written *atomic.Int64, started, stop chan struct{}) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		close(started)
		return err
	}
	defer file.Close()
	block := make([]byte, 1<<20)
	var once sync.Once
	defer once.Do(func() { close(started) })
	for written.Load() < 600<<20 {
		select {
		case <-stop:
			return nil
		default:
		}
		if _, err := file.Write(block); err != nil {
			return err
		}
		if err := file.Sync(); err != nil {
			return err
		}
		if written.Add(int64(len(block))) >= 100<<20 {
			once.Do(func() { close(started) })
		}
	}
	<-stop
	return nil
}

func filesystemBytes(t *testing.T, path string) int64 {
	t.Helper()
	total, _, err := filesystemSpace(path)
	if err != nil {
		t.Fatal(err)
	}
	return total
}

// Staged from a sandbox with a mount namespace of its own (fastploy-agent.service's PrivateTmp, which receives the
// host's mounts and sends none back), a volume is mounted in the host's namespace, where containerd sees it, and the
// sandbox sees it too. The drill runs this test under systemd-run with the Agent unit's sandbox.
func TestStagingFromTheAgentsSandboxMountsInTheHostsNamespace(t *testing.T) {
	ctx := context.Background()
	staging, err := os.MkdirTemp("/run", "fastploy-staging-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(staging) })
	store, err := Open(Config{Root: volumeFilesystem(t, "8G"), Staging: staging, Host: InHostNamespace})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.CreateVolume(ctx, "vol-host", Size{}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	path, err := store.Stage(ctx, "vol-host", nil)
	if err != nil {
		t.Fatal(err)
	}
	inHost := func(args ...string) (string, error) {
		output, err := InHostNamespace(ctx, args[0], args[1:]...)
		return strings.TrimSpace(string(output)), err
	}
	hostMounts, err := inHost("cat", "/proc/self/mounts")
	if err != nil {
		t.Fatal(err)
	}
	if line := mountAt(t, hostMounts, path); !strings.HasPrefix(line, "/dev/loop") {
		t.Fatalf("the host's namespace has %q at %s", line, path)
	}
	if line := mountAt(t, ownMounts(t), path); !strings.HasPrefix(line, "/dev/loop") {
		t.Fatalf("the sandbox has %q at %s", line, path)
	}
	if err := os.WriteFile(filepath.Join(path, "seen"), []byte("from the sandbox"), 0o600); err != nil {
		t.Fatal(err)
	}
	if data, err := inHost("cat", filepath.Join(path, "seen")); err != nil || data != "from the sandbox" {
		t.Fatalf("the host reads %q, %v", data, err)
	}
	if err := store.Unstage(ctx, "vol-host"); err != nil {
		t.Fatal(err)
	}
	hostMounts, err = inHost("cat", "/proc/self/mounts")
	if err != nil {
		t.Fatal(err)
	}
	if line := mountAt(t, hostMounts, path); line != "" {
		t.Fatalf("still mounted in the host's namespace: %s", line)
	}
}

func ownMounts(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile("/proc/self/mounts")
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// mountAt is the line of a mounts table (proc_mounts(5)) whose mount point is path, "" when none is.
func mountAt(t *testing.T, mounts, path string) string {
	t.Helper()
	for line := range strings.SplitSeq(mounts, "\n") {
		if fields := strings.Fields(line); len(fields) > 3 && fields[1] == path {
			return line
		}
	}
	return ""
}

// losetup --detach on a loop device something still holds open (udev probes one after its unmount) only marks it to
// clear itself on the last close. Unstage returns once the kernel has let go of it, and a mount never reuses a loop
// device that is being detached: the kernel would clear it under the mount, which then finds no filesystem.
func TestALoopDeviceStillHeldOpenIsNeverReused(t *testing.T) {
	ctx := context.Background()
	store := stagingStore(t)
	if _, err := store.CreateVolume(ctx, "vol-held", Size{}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Stage(ctx, "vol-held", nil); err != nil {
		t.Fatal(err)
	}
	image := store.files.volumeImage("vol-held")
	holder := holdOpen(t, attachmentOf(t, image).loop.Name)
	unstaged := make(chan error, 1)
	go func() { unstaged <- store.Unstage(ctx, "vol-held") }()
	awaitAutoclear(t, attachmentOf(t, image).loop.Name)
	select {
	case err := <-unstaged:
		t.Fatalf("unstaged while the kernel still held the loop device: %v", err)
	default:
	}
	holder.Close()
	if err := <-unstaged; err != nil {
		t.Fatal(err)
	}
	if state := attachmentOf(t, image); state.attached {
		t.Fatalf("still attached after the unstage: %+v", state)
	}

	// A loop device detached while held open, then a read-only mount for a copy.
	loop := strings.TrimSpace(mustRun(t, "losetup", "--find", "--show", "--direct-io=on", "--sector-size", "4096",
		image))
	holder = holdOpen(t, loop)
	mustRun(t, "losetup", "--detach", loop)
	awaitAutoclear(t, loop)
	var mounted []string
	store.config.Host = func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "mount" {
			device := args[len(args)-2]
			mounted = append(mounted, device+" autoclear="+strings.TrimSpace(mustRun(t, "losetup", "--list",
				"--noheadings", "--output", "AUTOCLEAR", device)))
		}
		return run(ctx, name, args...)
	}
	release := time.AfterFunc(500*time.Millisecond, func() { holder.Close() })
	defer release.Stop()
	directory := t.TempDir()
	if _, err := store.MountAt(ctx, directory, "vol-held", true); err != nil {
		t.Fatal(err)
	}
	if len(mounted) != 1 || !strings.HasSuffix(mounted[0], "autoclear=0") {
		t.Errorf("mounted %v: a loop device being detached", mounted)
	}
	if err := store.UnmountAt(ctx, directory, "vol-held"); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteVolume(ctx, "vol-held"); err != nil {
		t.Fatal(err)
	}
}

func attachmentOf(t *testing.T, image string) attachment {
	t.Helper()
	state, err := imageAttachment(context.Background(), image)
	if err != nil {
		t.Fatal(err)
	}
	return state
}

// holdOpen opens a loop device as udev's probe does; Cleanup closes it if the test has not.
func holdOpen(t *testing.T, device string) *os.File {
	t.Helper()
	file, err := os.Open(device)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { file.Close() })
	return file
}

// awaitAutoclear waits until losetup --detach has marked a loop device to clear itself on its last close.
func awaitAutoclear(t *testing.T, device string) {
	t.Helper()
	for range 3000 {
		output, err := run(context.Background(), "losetup", "--list", "--noheadings", "--output", "AUTOCLEAR", device)
		if err != nil {
			t.Fatal(err)
		}
		if strings.TrimSpace(string(output)) == "1" {
			return
		}
		<-time.After(10 * time.Millisecond)
	}
	t.Fatalf("%s was never marked to clear itself", device)
}

// A volume left attached to a loop device that something still holds open (udev's probe) moves to returned/ only
// once the kernel has let go of the device: the device would otherwise keep the copy open on the volume filesystem,
// which then cannot be unmounted.
func TestReturnWaitsUntilTheKernelLetsGoOfTheLoopDevice(t *testing.T) {
	ctx := context.Background()
	store := stagingStore(t)
	if _, err := store.CreateVolume(ctx, "vol-held-away", Size{Required: 1}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	loop := strings.TrimSpace(mustRun(t, "losetup", "--find", "--show", "--direct-io=on", "--sector-size", "4096",
		store.files.volumeImage("vol-held-away")))
	holder := holdOpen(t, loop)
	var released atomic.Bool
	release := time.AfterFunc(2*time.Second, func() {
		released.Store(true)
		holder.Close()
	})
	defer release.Stop()
	if _, found, err := store.Return(ctx, "vol-held-away"); err != nil || !found {
		t.Fatalf("return: %v, found %v", err, found)
	}
	if !released.Load() {
		t.Fatal("returned while the kernel still held the loop device")
	}
	if state := attachmentOf(t, store.files.returnedImage("vol-held-away")); state.attached {
		t.Fatalf("the returned copy is still attached: %+v", state)
	}
}

// A volume restored on another Server while this one was away moves to returned/ with its data and the SHA-256 of its
// image, still counts against the filesystem, is reported there, and is deleted only by volume.delete; a staged one is
// refused until its container stopped.
func TestReturnKeepsTheCopyApartWithItsChecksum(t *testing.T) {
	ctx := context.Background()
	store := stagingStore(t)
	if _, err := store.CreateVolume(ctx, "vol-away", Size{Required: 512 << 20}, Source{}, Format{}); err != nil {
		t.Fatal(err)
	}
	path, err := store.Stage(ctx, "vol-away", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(path, "written-while-cut-off"), []byte("kept apart"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Return(ctx, "vol-away"); !errors.Is(err, ErrInUse) {
		t.Fatalf("returned a staged volume: %v", err)
	}
	if err := store.Unstage(ctx, "vol-away"); err != nil {
		t.Fatal(err)
	}
	available, err := store.Available()
	if err != nil {
		t.Fatal(err)
	}
	record, found, err := store.Return(ctx, "vol-away")
	if err != nil || !found || record.SizeBytes != 512<<20 || len(record.SHA256) != 64 {
		t.Fatalf("record %+v, %v, %v", record, found, err)
	}
	image, err := os.Open(store.files.returnedImage("vol-away"))
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.New()
	_, err = io.Copy(hash, image)
	image.Close()
	if want := hex.EncodeToString(hash.Sum(nil)); err != nil || want != record.SHA256 {
		t.Fatalf("SHA-256 %s, the file's %s (%v)", record.SHA256, want, err)
	}
	if after, err := store.Available(); err != nil || after != available {
		t.Fatalf("available %d, then %d (%v): a returned copy still holds its space", available, after, err)
	}
	if _, err := store.Stage(ctx, "vol-away", nil); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a returned copy was staged: %v", err)
	}
	usage, err := store.Usage(ctx)
	if err != nil || len(usage.Volumes) != 0 || len(usage.Returned) != 1 || usage.Returned[0].SHA256 != record.SHA256 {
		t.Fatalf("usage %+v, %v", usage, err)
	}
	loop := strings.TrimSpace(mustRun(t, "losetup", "--find", "--show", "--read-only",
		store.files.returnedImage("vol-away")))
	target := t.TempDir()
	mustRun(t, "mount", "-o", "ro,nouuid", loop, target)
	data, err := os.ReadFile(filepath.Join(target, "written-while-cut-off"))
	mustRun(t, "umount", target)
	detach(t, loop)
	if err != nil || string(data) != "kept apart" {
		t.Fatalf("the copy's data %q, %v", data, err)
	}
	if err := store.DeleteVolume(ctx, "vol-away"); err != nil {
		t.Fatal(err)
	}
	if usage, err := store.Usage(ctx); err != nil || len(usage.Returned) != 0 {
		t.Fatalf("usage after delete %+v, %v", usage, err)
	}
}
