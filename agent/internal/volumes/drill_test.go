//go:build integration && drill && linux

// The volume filesystem drill, run by tools/drills/dr-1-volumes.sh in guests of a set root size and filesystem: install
// step 6 with the guest's systemd and the real Agent as fastploy-volumes.service's
// binary, a second install, repair, a boot of the unit, uninstall keeping the data, install again and uninstall with
// --erase-data, on a loop file or a named device. FASTPLOY_DRILL_CHOICE is the install's choice
// ({"device","wipeDevice","builds"}); FASTPLOY_DRILL_REFUSED is the refusal expected instead.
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
