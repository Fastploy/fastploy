//go:build integration && drill && linux

// The volume filesystem drill, run by tools/drills/dr-1-volumes.sh in guests of a set root size and filesystem: install
// step 6 with the guest's systemd and the real Agent as fastploy-volumes.service's
// binary, a second install, repair, a boot of the unit, uninstall keeping the data, install again and uninstall with
// --erase-data, on a loop file or a named device. FASTPLOY_DRILL_CHOICE is the install's choice
// ({"device","wipeDevice","builds"}); FASTPLOY_DRILL_REFUSED is the refusal expected instead.
//
// The volume filesystem grows under load, run by tools/drills/dr-12-volume-growth.sh in a guest. TestDR12Make makes it
// in loop mode on the guest's root; the script then grows the guest's root, as a customer
// grows a disk; TestDR12GrowUnderLoad grows the loop file into the new space with `fastploy-agent volumes grow`, as the
// volumes.grow work runs it, while fio writes and verifies in the volume filesystem and inside a volume image on it;
// TestDR12Remove takes it apart.
package volumes

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDR1VolumeFilesystemOnThisServer(t *testing.T) {
	var given struct {
		Device     string `json:"device"`
		WipeDevice bool   `json:"wipeDevice"`
		Builds     bool   `json:"builds"`
	}
	if err := json.Unmarshal([]byte(os.Getenv("FASTPLOY_DRILL_CHOICE")), &given); err != nil {
		t.Fatalf("FASTPLOY_DRILL_CHOICE: %v", err)
	}
	choice := Choice{Device: given.Device, WipeDevice: given.WipeDevice, Builds: given.Builds}
	system := System()
	ctx := context.Background()
	t.Cleanup(func() { _, _ = system.Uninstall(context.Background(), true) })

	detail, err := system.Install(ctx, choice)
	if refusal := os.Getenv("FASTPLOY_DRILL_REFUSED"); refusal != "" {
		if err == nil || !strings.Contains(err.Error(), refusal) {
			t.Fatalf("install did not refuse with %q: %v", refusal, err)
		}
		if left := sh(t, "ls "+system.Paths.LoopFile+"* "+system.Paths.State+" 2>/dev/null; true"); left != "" {
			t.Fatalf("the refused install left %s", left)
		}
		t.Logf("refused: %v", err)
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	t.Log(detail)
	mount := system.Paths.Mount
	sh(t, "systemctl is-active "+UnitName+" && echo kept > "+mount+"/marker")
	if choice.Device == "" {
		checkLoopFile(t, system, choice)
	}

	unit := system.Paths.Units + "/" + UnitName
	installed := sh(t, "stat --format='%y' "+unit+" "+system.Paths.State+"; findmnt --noheadings "+mount)
	if _, err := system.Install(ctx, choice); err != nil {
		t.Fatal(err)
	}
	if again := sh(t, "stat --format='%y' "+unit+" "+system.Paths.State+"; findmnt --noheadings "+mount); again != installed {
		t.Fatalf("a second install changed the Server:\nbefore\n%s\nafter\n%s", installed, again)
	}

	// Repair: unmounted and detached, as after a failed boot; installing again puts it back and keeps the data.
	takeApart := "umount " + mount + " && (losetup --list --noheadings --output NAME --associated " +
		system.Paths.LoopFile + " | xargs -r -n1 losetup --detach)"
	sh(t, takeApart)
	if _, err := system.Install(ctx, choice); err != nil {
		t.Fatal(err)
	}
	if got := sh(t, "cat "+mount+"/marker"); got != "kept" {
		t.Fatalf("after repair the marker reads %q", got)
	}
	// A boot: the unit, `fastploy-agent boot volumes`, attaches and mounts it again.
	sh(t, takeApart+" && systemctl restart "+UnitName)
	if got := sh(t, "cat "+mount+"/marker"); got != "kept" {
		t.Fatalf("after a boot the marker reads %q", got)
	}

	// Uninstall keeps the filesystem; installing again keeps its data; uninstall with --erase-data erases it.
	if _, err := system.Uninstall(ctx, false); err != nil {
		t.Fatal(err)
	}
	if left := sh(t, "ls "+unit+" 2>/dev/null; ls /etc/fastploy; findmnt "+mount+"; true"); left != "volumes.json" {
		t.Fatalf("uninstall left:\n%s", left)
	}
	if _, err := system.Install(ctx, choice); err != nil {
		t.Fatalf("installing again: %v", err)
	}
	if got := sh(t, "cat "+mount+"/marker"); got != "kept" {
		t.Fatalf("installing again lost the data: %q", got)
	}
	detail, err = system.Uninstall(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Log(detail)
	if choice.Device == "" {
		if left := sh(t, "ls "+system.Paths.LoopFile+" 2>/dev/null; true"); left != "" {
			t.Fatal("--erase-data kept the loop file")
		}
	} else if got := sh(t, "blkid -p "+choice.Device+" || true"); got != "" {
		t.Fatalf("--erase-data left %s", got)
	}
}

// checkLoopFile checks the loop file's size: the free space less the reserve, rounded down to a GiB,
// preallocated, so what is left on the root for containerd's image store, logs and the system is the reserve and less
// than a GiB more; attached with direct I/O and 4,096-byte sectors.
func checkLoopFile(t *testing.T, system Volumes, choice Choice) {
	t.Helper()
	root := space(t, system.Paths.Root)
	reserve := Reserve(root.SizeBytes, choice.Builds)
	info, err := os.Stat(system.Paths.LoopFile)
	if err != nil {
		t.Fatal(err)
	}
	allocated, _ := SystemHost().AllocatedBytes(system.Paths.LoopFile)
	device := sh(t, "losetup --list --noheadings --output NAME --associated "+system.Paths.LoopFile)
	dio := sh(t, "cat /sys/block/"+filepath.Base(device)+"/loop/dio /sys/block/"+filepath.Base(device)+
		"/queue/logical_block_size | tr '\\n' ' '")
	t.Logf("root %s, reserve %s, loop file %s (%s allocated), %s free after, %s: dio and sector %s",
		Gibs(root.SizeBytes), Gibs(reserve), Gibs(info.Size()), Gibs(allocated), Gibs(root.FreeBytes), device, dio)
	for _, check := range []struct {
		failed bool
		why    string
	}{
		{info.Size()%GiB != 0, "its size is not a whole number of GiB"},
		{allocated < info.Size(), fmt.Sprintf("it is sparse: %d of %d bytes", allocated, info.Size())},
		{root.FreeBytes < reserve, "it took the reserve"},
		{root.FreeBytes > reserve+GiB+256<<20, fmt.Sprintf("it left %d bytes, more than the reserve and a GiB",
			root.FreeBytes)},
		{dio != "1 4096", "its loop device lacks direct I/O or 4,096-byte sectors"},
	} {
		if check.failed {
			t.Errorf("the loop file is not as plan 2.10 says: %s", check.why)
		}
	}
}

func TestDR12Make(t *testing.T) {
	detail, err := System().Make(context.Background(), Choice{})
	if err != nil {
		t.Fatal(err)
	}
	t.Log(detail)
}

func TestDR12GrowUnderLoad(t *testing.T) {
	system := System()
	by, err := strconv.ParseInt(os.Getenv("FASTPLOY_DRILL_GROW_BY_GIB"), 10, 64)
	if err != nil {
		t.Fatalf("FASTPLOY_DRILL_GROW_BY_GIB: %v", err)
	}
	info, err := os.Stat(system.Paths.LoopFile)
	if err != nil {
		t.Fatal(err)
	}
	target := info.Size() + by*GiB
	before := space(t, system.Paths.Mount)

	// A volume image inside, attached and mounted as the Agent stages one.
	image := filepath.Join(system.Paths.Mount, "dr12-volume.img")
	inner := filepath.Join(system.Paths.Mount, "dr12-volume")
	device := sh(t, fmt.Sprintf("truncate -s 8G %s && mkfs.xfs -q -m reflink=1 -s size=4096 %s && mkdir -p %s && "+
		"losetup --find --show --direct-io=on --sector-size 4096 %s", image, image, inner, image))
	sh(t, "mount -o nouuid "+device+" "+inner)
	t.Cleanup(func() {
		_ = exec.Command("umount", inner).Run()
		_ = exec.Command("losetup", "--detach", device).Run()
	})

	// fio writes 3 GiB in each, fsyncing every 16 writes, and reads every block back against its checksum.
	start := func(directory string) *exec.Cmd {
		command := exec.Command("fio", "--name=dr12", "--directory="+directory, "--rw=randwrite", "--bs=64k",
			"--size=3g", "--ioengine=psync", "--fsync=16", "--verify=crc32c", "--verify_fatal=1", "--do_verify=1",
			"--output-format=terse")
		command.Stdout, command.Stderr = os.Stdout, os.Stderr
		if err := command.Start(); err != nil {
			t.Fatal(err)
		}
		return command
	}
	used := func(directory string) int64 {
		got := space(t, directory)
		return got.SizeBytes - got.FreeBytes
	}
	usedBefore := []int64{used(system.Paths.Mount), used(inner)}
	loads := []*exec.Cmd{start(system.Paths.Mount), start(inner)}
	// The growth starts once fio has written 256 MiB in both.
	tick := time.NewTicker(500 * time.Millisecond)
	defer tick.Stop()
	deadline := time.After(2 * time.Minute)
	for used(system.Paths.Mount) < usedBefore[0]+256<<20 || used(inner) < usedBefore[1]+256<<20 {
		select {
		case <-tick.C:
		case <-deadline:
			t.Fatal("fio wrote less than 256 MiB in two minutes")
		}
	}
	output, growErr := exec.Command(system.Paths.Binary, "volumes", "grow", "--size", strconv.FormatInt(target, 10)).
		CombinedOutput()
	t.Logf("volumes grow: %s", output)
	for _, load := range loads {
		if err := load.Wait(); err != nil {
			t.Errorf("fio failed while the filesystem grew: %v", err)
		}
	}
	if growErr != nil {
		t.Fatal(growErr)
	}
	after := space(t, system.Paths.Mount)
	root := space(t, system.Paths.Root)
	t.Logf("volume filesystem %s → %s; root %s, %s free, reserve %s", Gibs(before.SizeBytes), Gibs(after.SizeBytes),
		Gibs(root.SizeBytes), Gibs(root.FreeBytes), Gibs(Reserve(root.SizeBytes, false)))
	if after.SizeBytes < before.SizeBytes+(by-1)*GiB {
		t.Fatalf("the volume filesystem did not grow by %d GiB", by)
	}
	if root.FreeBytes < Reserve(root.SizeBytes, false) {
		t.Fatal("the growth took the reserve")
	}
}

func TestDR12Remove(t *testing.T) {
	if _, err := System().Remove(context.Background(), true); err != nil {
		t.Fatal(err)
	}
}
