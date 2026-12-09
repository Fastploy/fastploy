package volumes

import (
	"slices"
	"strings"
	"testing"
)

func indexOf(ran []string, prefix string) int {
	return slices.IndexFunc(ran, func(command string) bool { return strings.HasPrefix(command, prefix) })
}

// A loop file this make created is removed when what follows fails, so no half-made file is kept afterwards.
func TestAFailedMakeRemovesTheLoopFileItCreated(t *testing.T) {
	for name, fail := range map[string]func(*fakeServer){
		"no direct I/O": func(h *fakeServer) { h.noDirectIO = true },
		"mkfs fails":    func(h *fakeServer) { h.failing = []string{"mkfs.xfs"} },
		"mount fails":   func(h *fakeServer) { h.failing = []string{"mount"} },
	} {
		t.Run(name, func(t *testing.T) {
			server := newLoopServer()
			fail(server)
			if _, err := server.volumes().Install(ctx, Choice{}); err == nil {
				t.Fatal("install passed")
			}
			if len(server.sizes) != 0 || len(server.loops) != 0 || server.root.FreeBytes != 72e9 {
				t.Fatalf("left the loop file %v or a loop device %v behind", server.sizes, server.loops)
			}
			if _, err := server.ReadFile(server.paths.State); err == nil {
				t.Fatal("left a record of a filesystem that was not made")
			}
		})
	}
}

// What an interrupted allocation left, a file being allocated or a short loop file, is never adopted.
func TestALeftoverAllocationIsNeverAdopted(t *testing.T) {
	server := newLoopServer()
	server.directories["/var/lib/fastploy"] = true
	server.sizes[server.paths.LoopFile+".new"], server.allocated[server.paths.LoopFile+".new"] = 3*GiB, 3*GiB
	server.sizes[server.paths.LoopFile], server.allocated[server.paths.LoopFile] = 0, 0
	server.root.FreeBytes -= 3 * GiB
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if got := server.sizes[server.paths.LoopFile]; got != 47*GiB {
		t.Fatalf("the loop file is %s, not the planned 47.0 GiB", Gibs(got))
	}
	if _, ok := server.sizes[server.paths.LoopFile+".new"]; ok {
		t.Fatal("left the interrupted allocation behind")
	}
	ran := server.mutations()
	if preallocate := indexOf(ran, "preallocate /var/lib/fastploy/volumes.img.new "); preallocate < 0 {
		t.Fatalf("did not allocate beside the loop file: %v", ran)
	}
}

// Nothing may write into the mount point while the filesystem is not mounted on it.
func TestTheMountPointIsImmutableUntilMounted(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	ran := server.mutations()
	immutable, mount := indexOf(ran, "immutable /var/lib/fastploy/volumes true"), indexOf(ran, "mount ")
	if immutable < 0 || mount < immutable || !server.immutable[server.paths.Mount] {
		t.Fatalf("ran %v", ran)
	}
	if _, err := server.volumes().Remove(ctx, false); err != nil {
		t.Fatal(err)
	}
	if server.immutable[server.paths.Mount] {
		t.Fatal("the mount point stayed immutable after uninstall")
	}
}

// Uninstall keeping the data leaves a marker, and a kept target is never formatted, whatever the wipe flag.
func TestAKeptTargetIsNeverFormatted(t *testing.T) {
	server := newDeviceServer()
	volumes := server.volumes()
	choice := Choice{Device: testDevice, WipeDevice: true}
	if _, err := volumes.Install(ctx, choice); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Remove(ctx, false); err != nil {
		t.Fatal(err)
	}
	if state, _ := server.ReadFile(server.paths.State); !strings.Contains(string(state), `"phase": "kept"`) {
		t.Fatalf("no kept marker: %s", state)
	}
	server.signatures[testDevice] = []Signature{{Type: "ext4"}}
	server.mutations()
	if _, err := volumes.Install(ctx, choice); err == nil || formats(server.mutations()) != 0 {
		t.Fatalf("formatted a kept device: %v", err)
	}
}

// The record says "making" before mkfs runs, and only while it does may the target be formatted again.
func TestTheRecordSaysMakingBeforeTheFormat(t *testing.T) {
	server := newDeviceServer()
	server.failing = []string{"mkfs.xfs"}
	if _, err := server.volumes().Install(ctx, Choice{Device: testDevice}); err == nil {
		t.Fatal("install passed")
	}
	if state, _ := server.ReadFile(server.paths.State); !strings.Contains(string(state), `"phase": "making"`) {
		t.Fatalf("the record does not say making: %q", state)
	}
	server.failing = nil
	if _, err := server.volumes().Install(ctx, Choice{Device: testDevice}); err != nil {
		t.Fatalf("the make that was interrupted did not finish: %v", err)
	}
	if state, _ := server.ReadFile(server.paths.State); !strings.Contains(string(state), `"phase": "made"`) {
		t.Fatalf("the record does not say made: %q", state)
	}
}

// Losetup never attaches the file twice, and the loop device the filesystem is mounted from is the one used.
func TestTheMountedLoopDeviceIsTheOneUsed(t *testing.T) {
	server, volumes := installedLoop(t)
	other := newLoopServer()
	if _, err := other.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if indexOf(other.mutations(), "losetup --find --show --nooverlap ") < 0 {
		t.Fatal("losetup may attach the loop file a second time")
	}
	// A second loop device over the same file, listed first: growth must take the mounted one.
	server.loops["/dev/loop1"] = &fakeLoop{file: server.paths.LoopFile, number: "7:1", dio: true, size: 47 * GiB}
	server.root.FreeBytes += 10 * GiB
	if _, err := volumes.Grow(ctx, size(48*GiB)); err != nil {
		t.Fatal(err)
	}
	if ran := server.mutations(); !slices.Contains(ran, "losetup --set-capacity /dev/loop3") {
		t.Fatalf("ran %v", ran)
	}
}

// Boot fills the loop file's holes only when the root has the room, and mounts all the same, with a warning in
// the facts.
func TestBootMountsWhenTheRootCannotFillTheHoles(t *testing.T) {
	server := newLoopServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	server.loops, server.mounts = map[string]*fakeLoop{}, map[string]string{}
	server.allocated[server.paths.LoopFile] -= 30 * GiB
	server.root.FreeBytes = 10 * GiB
	server.mutations()
	if err := volumes.Boot(ctx); err != nil {
		t.Fatal(err)
	}
	if server.mounts[server.paths.Mount] == "" || indexOf(server.mutations(), "allocate") >= 0 {
		t.Fatal("did not mount, or filled holes the root has no room for")
	}
	facts := volumes.Facts(ctx)
	if facts == nil || facts.Error == nil || !strings.Contains(*facts.Error, "the loop file holds 17.0 GiB of its 47.0 GiB") ||
		facts.SizeBytes == 0 {
		t.Fatalf("facts %+v", facts)
	}
}

// A kept loop file installed again with the Builds role keeps the Builds role's reserve, or is refused.
func TestAKeptLoopFileWithTheBuildsRoleNeedsItsReserve(t *testing.T) {
	server := newLoopServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Remove(ctx, false); err != nil {
		t.Fatal(err)
	}
	_, err := volumes.Install(ctx, Choice{Builds: true})
	if err == nil || !strings.Contains(err.Error(), "reserve 40.0 GiB with the Builds role") {
		t.Fatalf("error %v", err)
	}
	server.root.FreeBytes += 25 * GiB
	if _, err := volumes.Install(ctx, Choice{Builds: true}); err != nil {
		t.Fatal(err)
	}
}

// Uninstall keeping the data, then uninstall with --erase-data, erases the device the first one kept.
func TestATwoStepEraseWipesTheKeptDevice(t *testing.T) {
	server := newDeviceServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{Device: testDevice}); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Remove(ctx, false); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Remove(ctx, true); err != nil {
		t.Fatal(err)
	}
	if len(server.signatures[testDevice]) != 0 {
		t.Fatal("the second uninstall did not erase the device the first kept")
	}
	if _, err := server.ReadFile(server.paths.State); err == nil {
		t.Fatal("the kept marker stayed after the erase")
	}
}

// No device nodes or setuid programs from the volume filesystem, and its root is not readable to others.
func TestTheVolumeFilesystemIsMountedNodevNosuid(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	ran := server.mutations()
	mount := slices.Index(ran, "mount -t xfs -o noatime,inode64,nodev,nosuid /dev/loop3 /var/lib/fastploy/volumes")
	if mount < 0 || slices.Index(ran, "chmod 0711 /var/lib/fastploy/volumes") < mount {
		t.Fatalf("ran %v", ran)
	}
}

// The Agent, which stages volumes into containers, and containerd start only after the volume filesystem's unit, and
// neither requires it: a storage fault never stops stateless Apps.
func TestTheUnitRunsBeforeTheAgentAndContainerd(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	unit := server.files[server.paths.Units+"/"+UnitName]
	if !strings.Contains(unit, "\nBefore=fastploy-agent.service fastploy-containerd.service\n") ||
		!strings.Contains(unit, "\nExecStart=/usr/local/bin/fastploy-agent boot volumes\n") ||
		strings.Contains(unit, "Requires") || strings.Contains(unit, "RequiredBy") {
		t.Fatalf("unit:\n%s", unit)
	}
	for path := range server.files {
		if path != server.paths.State && path != server.paths.Units+"/"+UnitName {
			t.Fatalf("step 6 wrote %s", path)
		}
	}
}

// Installing again on a kept loop file fills what a trim punched in it.
func TestMakeFillsTheHolesOfAKeptLoopFile(t *testing.T) {
	server := newLoopServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Remove(ctx, false); err != nil {
		t.Fatal(err)
	}
	server.allocated[server.paths.LoopFile] -= 5 * GiB
	server.root.FreeBytes += 5 * GiB
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if server.allocated[server.paths.LoopFile] != server.sizes[server.paths.LoopFile] {
		t.Fatal("the kept loop file stayed sparse")
	}
}

// The device path is checked again wherever it is read: a record or a choice that leaves /dev/disk/by-id/ is refused
// before anything touches the device.
func TestTheDevicePathIsCheckedWhereverItIsRead(t *testing.T) {
	bad := "/dev/disk/by-id/../../sda"
	server := newDeviceServer()
	server.numbers[bad] = "8:0"
	_ = server.WriteFile(server.paths.State, []byte(`{"device":"`+bad+`","builds":false,"phase":"made"}`), 0o600)
	if err := server.volumes().Boot(ctx); err == nil || !strings.Contains(err.Error(), "names "+bad) {
		t.Fatalf("boot: %v", err)
	}
	server = newDeviceServer()
	server.numbers[bad] = "8:0"
	_, err := server.volumes().Make(ctx, Choice{Device: bad, WipeDevice: true})
	if err == nil || !strings.Contains(err.Error(), "volume device "+bad) || indexOf(server.mutations(), "wipefs") >= 0 {
		t.Fatalf("make: %v", err)
	}
}

// A loop device the kernel released a moment before losetup detached it is detached; any other failure is not.
func TestRemoveTakesALoopDeviceAlreadyReleasedAsDetached(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	server.releasedLoops = true
	if _, err := server.volumes().Remove(ctx, true); err != nil {
		t.Fatalf("remove failed on a released loop device: %v", err)
	}
	if len(server.loops) != 0 {
		t.Fatalf("left loop devices %v", server.loops)
	}

	server = newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	server.failing = []string{"losetup --detach"}
	if _, err := server.volumes().Remove(ctx, true); err == nil {
		t.Fatal("remove passed though losetup failed")
	}
}
