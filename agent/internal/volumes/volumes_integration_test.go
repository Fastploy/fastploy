//go:build integration && linux

// These tests make the volume filesystem on the real kernel they run on, as root with xfsprogs, in a throwaway Incus
// guest on the test bed (the go-integration job). The guest's root is 10 GiB, smaller than loop mode allows, so each
// test gives the volume filesystem a root of its own: an ext4 filesystem
// on a sparse file, sized as a Server's root, of which only what is written takes the guest's disk.
package volumes

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func sh(t *testing.T, command string) string {
	t.Helper()
	output, err := exec.Command("sh", "-c", command).CombinedOutput()
	if err != nil {
		t.Fatalf("%s: %v\n%s", command, err, output)
	}
	return strings.TrimSpace(string(output))
}

// sizedRoot is a root filesystem of size on a sparse file beside the guest's own data (/tmp may be a tmpfs, which
// would count against the guest's memory), with the volume filesystem's paths on it. Everything is taken apart after.
func sizedRoot(t *testing.T, size string) Volumes {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Fatal("these tests need root: run them in a T1 guest")
	}
	directory, err := os.MkdirTemp("/var/tmp", "fastploy-volumes-test-")
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(directory, "root")
	sh(t, fmt.Sprintf("truncate -s %s %s/root.img && mkfs.ext4 -q -E nodiscard %s/root.img && mkdir %s && "+
		"mount -o loop %s/root.img %s", size, directory, directory, root, directory, root))
	paths := Paths{Root: root, LoopFile: filepath.Join(root, LoopFileName), Mount: filepath.Join(root, "fastploy/volumes"),
		State: filepath.Join(root, "etc/volumes.json"), Units: filepath.Join(root, "units"), Binary: "/bin/false"}
	if err := os.MkdirAll(filepath.Dir(paths.LoopFile), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = exec.Command("umount", paths.Mount).Run()
		_ = exec.Command("sh", "-c", "losetup --associated "+paths.LoopFile+" --list --noheadings --output NAME | "+
			"xargs -r -n1 losetup --detach").Run()
		_ = exec.Command("umount", "--detach-loop", root).Run()
		_ = os.RemoveAll(directory)
	})
	return Volumes{Host: SystemHost(), Paths: paths}
}

func space(t *testing.T, path string) Space {
	t.Helper()
	got, err := SystemHost().Filesystem(path)
	if err != nil {
		t.Fatal(err)
	}
	return got
}

// loopOf is the loop device of the loop file, with its direct I/O and sector size as the kernel reports them.
func loopOf(t *testing.T, file string) (name string, dio bool, sector string) {
	t.Helper()
	name = sh(t, "losetup --list --noheadings --output NAME --associated "+file)
	base := "/sys/block/" + filepath.Base(name)
	return name, sh(t, "cat "+base+"/loop/dio") == "1", sh(t, "cat "+base+"/queue/logical_block_size")
}

// The loop file is preallocated and sized from the root's free space, attached with direct I/O and 4,096-byte sectors,
// and holds an XFS filesystem with reflink, labelled; making it again changes nothing.
func TestLoopModeOnARealKernel(t *testing.T) {
	volumes := sizedRoot(t, "80G")
	root := space(t, volumes.Paths.Root)
	plan := PlanLoop(root.SizeBytes, root.FreeBytes, false)
	if _, err := volumes.Make(context.Background(), Choice{}); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(volumes.Paths.LoopFile)
	if err != nil {
		t.Fatal(err)
	}
	allocated, _ := SystemHost().AllocatedBytes(volumes.Paths.LoopFile)
	if info.Size() != plan.LoopBytes || allocated < info.Size() {
		t.Fatalf("loop file %d bytes, %d allocated, plan %+v", info.Size(), allocated, plan)
	}
	device, dio, sector := loopOf(t, volumes.Paths.LoopFile)
	if !dio || sector != "4096" {
		t.Fatalf("%s: direct I/O %v, sectors %s", device, dio, sector)
	}
	// Discard is off where sysfs is writable; a container's is read-only, and boot fills the holes instead.
	t.Logf("%s passes on discards of up to %s bytes", device, sh(t, "cat /sys/block/"+filepath.Base(device)+
		"/queue/discard_max_bytes"))
	if got := sh(t, "xfs_info "+volumes.Paths.Mount); !strings.Contains(got, "reflink=1") || !strings.Contains(got, "crc=1") {
		t.Fatalf("xfs_info:\n%s", got)
	}
	if got := sh(t, "blkid -o value -s LABEL "+device); got != Label {
		t.Fatalf("label %q", got)
	}
	if got := sh(t, "findmnt --noheadings --output OPTIONS "+volumes.Paths.Mount); !strings.Contains(got, "noatime") ||
		!strings.Contains(got, "inode64") || !strings.Contains(got, "nodev") || !strings.Contains(got, "nosuid") {
		t.Fatalf("mount options %q", got)
	}
	if got := sh(t, "stat --format=%a "+volumes.Paths.Mount); got != "711" {
		t.Fatalf("the volume filesystem's root has mode %s", got)
	}
	// The root keeps the reserve for containerd's image store, logs and the system, and not a GiB more.
	if left := space(t, volumes.Paths.Root).FreeBytes; left < plan.ReserveBytes || left > plan.ReserveBytes+GiB {
		t.Fatalf("the root has %s free, reserve %s", Gibs(left), Gibs(plan.ReserveBytes))
	}
	marker := filepath.Join(volumes.Paths.Mount, "marker")
	if err := os.WriteFile(marker, []byte("kept"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Make(context.Background(), Choice{}); err != nil {
		t.Fatal(err)
	}
	if again, _, _ := loopOf(t, volumes.Paths.LoopFile); again != device {
		t.Fatalf("attached again as %s", again)
	}
	if content, err := os.ReadFile(marker); err != nil || string(content) != "kept" {
		t.Fatalf("the filesystem was made again: %v", err)
	}
}

// Install step 6 with the guest's systemd: the unit written, enabled and started, a second install that changes
// nothing, Installed true until the filesystem is unmounted, repair mounting it again with the data, and uninstall
// removing the unit and keeping the data. The unit's binary is /bin/true: boot itself is the next test's.
func TestStepSixWithSystemd(t *testing.T) {
	volumes := sizedRoot(t, "80G")
	volumes.Paths.Units, volumes.Paths.Binary = "/etc/systemd/system", "/bin/true"
	ctx := context.Background()
	t.Cleanup(func() {
		_ = exec.Command("systemctl", "disable", "--now", UnitName).Run()
		_ = os.Remove(volumes.Paths.Units + "/" + UnitName)
		_ = exec.Command("systemctl", "daemon-reload").Run()
	})
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if installed, err := volumes.Installed(ctx, Choice{}); err != nil || !installed {
		t.Fatalf("installed %v, %v", installed, err)
	}
	if got := sh(t, "systemctl is-enabled "+UnitName+" && systemctl is-active "+UnitName); got != "enabled\nactive" {
		t.Fatalf("the unit is %q", got)
	}
	unit := volumes.Paths.Units + "/" + UnitName
	written, _ := os.Stat(unit)
	marker := filepath.Join(volumes.Paths.Mount, "marker")
	if err := os.WriteFile(marker, []byte("kept"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if again, _ := os.Stat(unit); !again.ModTime().Equal(written.ModTime()) {
		t.Fatal("a second install wrote the unit again")
	}
	sh(t, "umount "+volumes.Paths.Mount)
	if installed, _ := volumes.Installed(ctx, Choice{}); installed {
		t.Fatal("installed while the filesystem is not mounted")
	}
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if content, err := os.ReadFile(marker); err != nil || string(content) != "kept" {
		t.Fatalf("repair lost the data: %v", err)
	}
	if _, err := volumes.Uninstall(ctx, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(unit); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("uninstall left the unit: %v", err)
	}
	if detail, err := volumes.Make(ctx, Choice{}); err != nil || !strings.Contains(detail, "kept with its data") {
		t.Fatalf("the next install did not keep the data: %q, %v", detail, err)
	}
}

// After a reboot nothing is attached or mounted: boot attaches and mounts again, and fills what a trim punched out
// of the loop file, so it never stays sparse. Uninstall without erase keeps the data for the next install, and
// with erase deletes the loop file.
func TestBootAfterATrimAndUninstallKeepingTheData(t *testing.T) {
	volumes := sizedRoot(t, "80G")
	ctx := context.Background()
	if _, err := volumes.Make(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(volumes.Paths.Mount, "marker")
	sh(t, "head -c 64M /dev/urandom > "+marker+" && head -c 1G /dev/zero > "+marker+".big && sync && rm "+marker+
		".big && fstrim "+volumes.Paths.Mount+" || true")
	sum := sh(t, "sha256sum < "+marker)
	info, _ := os.Stat(volumes.Paths.LoopFile)
	trimmed, _ := SystemHost().AllocatedBytes(volumes.Paths.LoopFile)
	t.Logf("after fstrim the loop file holds %d of %d bytes", trimmed, info.Size())

	// A reboot: nothing attached, nothing mounted; and nothing can write into the bare mount point meanwhile.
	device, _, _ := loopOf(t, volumes.Paths.LoopFile)
	sh(t, "umount "+volumes.Paths.Mount+" && losetup --detach "+device)
	if err := os.WriteFile(filepath.Join(volumes.Paths.Mount, "stray"), []byte("x"), 0o600); err == nil {
		t.Fatal("wrote into the mount point while the filesystem was not mounted")
	}
	if err := volumes.Boot(ctx); err != nil {
		t.Fatal(err)
	}
	allocated, _ := SystemHost().AllocatedBytes(volumes.Paths.LoopFile)
	if allocated < info.Size() {
		t.Fatalf("boot left the loop file sparse: %d of %d bytes", allocated, info.Size())
	}
	if got := sh(t, "sha256sum < "+marker); got != sum {
		t.Fatal("the data changed across the reboot")
	}
	// Uninstall without erase: unmounted and detached, the loop file and its data kept for the next install.
	if _, err := volumes.Remove(ctx, false); err != nil {
		t.Fatal(err)
	}
	if output := sh(t, "losetup --list --noheadings --associated "+volumes.Paths.LoopFile+"; findmnt "+
		volumes.Paths.Mount+" || true"); output != "" {
		t.Fatalf("left attached or mounted:\n%s", output)
	}
	if detail, err := volumes.Make(ctx, Choice{}); err != nil || !strings.Contains(detail, "kept with its data") ||
		sh(t, "sha256sum < "+marker) != sum {
		t.Fatalf("the next install did not keep the data: %q, %v", detail, err)
	}
	if _, err := volumes.Remove(ctx, true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(volumes.Paths.LoopFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("erase kept the loop file: %v", err)
	}
}

// Growth works online under load: writers keep writing and fsyncing through the loop file's growth,
// none sees an error, every block reads back as written, and the filesystem has the new size.
func TestGrowthUnderLoad(t *testing.T) {
	volumes := sizedRoot(t, "100G")
	ctx := context.Background()
	if _, err := volumes.Make(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	// The customer grows the root's disk and its filesystem: the loop file grows into that space.
	backing := filepath.Join(filepath.Dir(volumes.Paths.Root), "root.img")
	rootDevice := sh(t, "findmnt --noheadings --output SOURCE "+volumes.Paths.Root)
	sh(t, "truncate -s +12G "+backing+" && losetup --set-capacity "+rootDevice+" && resize2fs "+rootDevice)
	before := space(t, volumes.Paths.Mount)
	info, _ := os.Stat(volumes.Paths.LoopFile)
	target := info.Size() + 8*GiB

	stop := make(chan struct{})
	// synced gets one value for each block a writer wrote and synced, so the growth runs while they write.
	synced := make(chan struct{}, 1<<16)
	var wg sync.WaitGroup
	errs := make(chan error, 4)
	sums := make([]map[int][32]byte, 4)
	for writer := range 4 {
		sums[writer] = map[int][32]byte{}
		wg.Go(func() {
			path := filepath.Join(volumes.Paths.Mount, fmt.Sprintf("writer-%d", writer))
			file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
			if err != nil {
				errs <- err
				return
			}
			defer file.Close()
			block := make([]byte, 1<<20)
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				for j := range block {
					block[j] = byte(i*7 + j + writer)
				}
				if _, err := file.WriteAt(block, int64(i%256)<<20); err != nil {
					errs <- err
					return
				}
				if err := file.Sync(); err != nil {
					errs <- err
					return
				}
				sums[writer][i%256] = sha256.Sum256(block)
				select {
				case synced <- struct{}{}:
				default:
				}
			}
		})
	}
	// Enough synced blocks before and after to show the writers run through the growth. Each is a MiB written and fsynced
	// through the loop file, which a busy shared disk can take seconds over, so 16 suffice.
	waitForBlocks(t, synced, 16)
	detail, growErr := volumes.Grow(ctx, &target)
	waitForBlocks(t, synced, 16)
	close(stop)
	wg.Wait()
	close(errs)
	if growErr != nil {
		t.Fatal(growErr)
	}
	for err := range errs {
		t.Fatalf("a writer failed during growth: %v", err)
	}
	sh(t, "sync && echo 3 > /proc/sys/vm/drop_caches || true")
	for writer, written := range sums {
		data, err := os.ReadFile(filepath.Join(volumes.Paths.Mount, fmt.Sprintf("writer-%d", writer)))
		if err != nil {
			t.Fatal(err)
		}
		for offset, sum := range written {
			if got := sha256.Sum256(data[offset<<20 : (offset+1)<<20]); !bytes.Equal(got[:], sum[:]) {
				t.Fatalf("writer %d's block %d reads back differently", writer, offset)
			}
		}
	}
	after := space(t, volumes.Paths.Mount)
	if after.SizeBytes < before.SizeBytes+7*GiB {
		t.Fatalf("the filesystem is %s, was %s (%s)", Gibs(after.SizeBytes), Gibs(before.SizeBytes), detail)
	}
	if allocated, _ := SystemHost().AllocatedBytes(volumes.Paths.LoopFile); allocated < target {
		t.Fatalf("the grown loop file is sparse: %d of %d bytes", allocated, target)
	}
	t.Log(detail)
}

// waitForBlocks waits until the writers synced count more blocks.
func waitForBlocks(t *testing.T, synced <-chan struct{}, count int) {
	t.Helper()
	deadline := time.After(time.Minute)
	for range count {
		select {
		case <-synced:
		case <-deadline:
			t.Fatalf("the writers synced fewer than %d blocks in a minute", count)
		}
	}
}

// Two Servers' loop files at the same path, as two guests on one kernel have them: the volume filesystem takes only
// its own loop device, by the file's device and inode, never the other's by its path.
func TestTheLoopDeviceIsFoundByTheFileNotItsPath(t *testing.T) {
	volumes := sizedRoot(t, "80G")
	// Another filesystem holds a file at the loop file's path from its own root; another mount namespace attaches it
	// and ends, so the kernel names that loop device's file by the very path of this Server's loop file.
	other := t.TempDir()
	sh(t, fmt.Sprintf("mkdir -p %s%s && truncate -s 64M %s%s", other, filepath.Dir(volumes.Paths.LoopFile), other,
		volumes.Paths.LoopFile))
	attached := sh(t, fmt.Sprintf("unshare --mount sh -c 'mount --bind %s /mnt && losetup --find --show /mnt%s'",
		other, volumes.Paths.LoopFile))
	t.Cleanup(func() { _ = exec.Command("losetup", "--detach", attached).Run() })
	if back := sh(t, "losetup --list --noheadings --output BACK-FILE "+attached); back != volumes.Paths.LoopFile {
		t.Fatalf("the other loop device's file reads %q, not %q", back, volumes.Paths.LoopFile)
	}
	if _, err := volumes.Make(context.Background(), Choice{}); err != nil {
		t.Fatal(err)
	}
	if device, _, _ := loopOf(t, volumes.Paths.LoopFile); device == attached {
		t.Fatalf("took the other namespace's %s", attached)
	}
	if got := sh(t, "blkid -o value -s TYPE "+attached+" || true"); got != "" {
		t.Fatalf("formatted the other namespace's file: %s", got)
	}
}

// A named device: refused while it holds a filesystem, erased with the wipe flag, and wiped by uninstall's erase.
func TestANamedDeviceOnARealKernel(t *testing.T) {
	volumes := sizedRoot(t, "40G")
	ctx := context.Background()
	image := filepath.Join(volumes.Paths.Root, "device.img")
	loop := sh(t, "truncate -s 21G "+image+" && losetup --find --show "+image)
	link := fmt.Sprintf("%s/fastploy-volumes-test-%d", ByIDDirectory, os.Getpid())
	sh(t, "mkdir -p "+ByIDDirectory+" && ln -s "+loop+" "+link+" && mkfs.ext4 -q "+loop)
	t.Cleanup(func() {
		_ = exec.Command("umount", volumes.Paths.Mount).Run()
		_ = os.Remove(link)
		_ = exec.Command("losetup", "--detach", loop).Run()
	})
	choice := Choice{Device: link}
	if _, err := volumes.Make(ctx, choice); err == nil || !strings.Contains(err.Error(), "holds ext4") {
		t.Fatalf("error %v", err)
	}
	if got := sh(t, "blkid -o value -s TYPE "+loop); got != "ext4" {
		t.Fatalf("the device holds %q", got)
	}
	choice.WipeDevice = true
	if _, err := volumes.Make(ctx, choice); err != nil {
		t.Fatal(err)
	}
	if got := sh(t, "blkid -o value -s LABEL "+loop); got != Label {
		t.Fatalf("label %q", got)
	}
	if _, err := volumes.Remove(ctx, true); err != nil {
		t.Fatal(err)
	}
	if got := sh(t, "blkid -p "+loop+" || true"); got != "" {
		t.Fatalf("erase left %s", got)
	}
}
