package volumes

import (
	"maps"
	"slices"
	"strings"
	"testing"
	"time"
)

const testDevice = "/dev/disk/by-id/nvme-data"

func newLoopServer() *fakeServer { return newFakeServer(testPaths()) }

func newDeviceServer(signatures ...Signature) *fakeServer {
	server := newFakeServer(testPaths())
	server.numbers[testDevice] = "259:1"
	server.signatures[testDevice] = signatures
	return server
}

func formats(ran []string) int {
	count := 0
	for _, command := range ran {
		if strings.HasPrefix(command, "mkfs.xfs") {
			count++
		}
	}
	return count
}

// Loop mode on an 80 GB root with 72 GB free: a preallocated loop file of the free space less 20 GiB, rounded down
// to a GiB, attached with direct I/O and 4,096-byte sectors, formatted without discard, mounted.
func TestLoopModeMakesAPreallocatedLoopFileSizedByThePlan(t *testing.T) {
	server := newLoopServer()
	detail, err := server.volumes().Install(ctx, Choice{})
	if err != nil {
		t.Fatal(err)
	}
	want := PlanLoop(80e9, 72e9, false).LoopBytes
	if want != 47*GiB || server.sizes[server.paths.LoopFile] != want || server.allocated[server.paths.LoopFile] != want {
		t.Fatalf("loop file %d bytes, %d allocated, want %d", server.sizes[server.paths.LoopFile],
			server.allocated[server.paths.LoopFile], want)
	}
	ran := server.mutations()
	for _, command := range []string{
		"losetup --find --show --nooverlap --direct-io=on --sector-size 4096 /var/lib/fastploy/volumes.img",
		"no discard on /dev/loop3",
		"mkfs.xfs -q -f -K -m crc=1,reflink=1 -L fastploy-vol /dev/loop3",
		"mount -t xfs -o noatime,inode64,nodev,nosuid /dev/loop3 /var/lib/fastploy/volumes",
		"systemctl enable --now " + UnitName,
	} {
		if !slices.Contains(ran, command) {
			t.Errorf("did not run %q: %v", command, ran)
		}
	}
	if server.mounts[server.paths.Mount] != "7:3" || server.files[server.paths.State] != "{\n  \"builds\": false,\n  \"phase\": \"made\"\n}\n" {
		t.Fatalf("mounts %v, state %q", server.mounts, server.files[server.paths.State])
	}
	if !strings.Contains(detail, "a loop file, 47.0 GiB, is made") || !strings.Contains(detail, "20.1 GiB free on the root") {
		t.Fatalf("detail %q", detail)
	}
	// The unit is the only file step 6 writes beside the record: no other unit's configuration.
	if len(server.files) != 2 || server.files[server.paths.Units+"/"+UnitName] == "" {
		t.Fatalf("files %v", slices.Collect(maps.Keys(server.files)))
	}
}

func TestTheBuildsRoleKeepsALargerReserve(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{Builds: true}); err != nil {
		t.Fatal(err)
	}
	if got := server.sizes[server.paths.LoopFile]; got != 27*GiB {
		t.Fatalf("loop file %s", Gibs(got))
	}
}

// Image collection follows the root's reserve: the Apps' before install step 6 and when the record cannot be read, the
// Builds role's once the volume filesystem was made with it.
func TestRootSpaceIsTheRootsFreeSpaceAndItsReserve(t *testing.T) {
	server := newLoopServer()
	server.root = Space{SizeBytes: 200 * GiB, FreeBytes: 120 * GiB}
	volumes := server.volumes()
	if free, reserve, err := volumes.RootSpace(); err != nil || free != 120*GiB || reserve != 50*GiB {
		t.Fatalf("before step 6: free %s, reserve %s, %v", Gibs(free), Gibs(reserve), err)
	}
	if _, err := volumes.Install(ctx, Choice{Builds: true}); err != nil {
		t.Fatal(err)
	}
	server.root.FreeBytes = 85 * GiB
	if free, reserve, err := volumes.RootSpace(); err != nil || free != 85*GiB || reserve != 80*GiB {
		t.Fatalf("with the Builds role: free %s, reserve %s, %v", Gibs(free), Gibs(reserve), err)
	}
	server.files[server.paths.State] = "{"
	if _, reserve, err := volumes.RootSpace(); err != nil || reserve != 50*GiB {
		t.Fatalf("with an unreadable record: reserve %s, %v", Gibs(reserve), err)
	}
}

// Under 20 GiB left for the loop file after the reserve, loop mode is refused with the figures, and nothing is left.
func TestLoopModeOnASmallRootIsRefusedWithTheFigures(t *testing.T) {
	server := newLoopServer()
	server.root = Space{SizeBytes: 40e9, FreeBytes: 32e9}
	_, err := server.volumes().Install(ctx, Choice{})
	if err == nil || !strings.Contains(err.Error(), "root 37.3 GiB, 29.8 GiB free, reserve 20.0 GiB, loop file 9.0 GiB, "+
		"11.0 GiB short of the 20 GiB loop mode needs") {
		t.Fatalf("error %v", err)
	}
	if len(server.sizes) != 0 || len(server.loops) != 0 || formats(server.mutations()) != 0 {
		t.Fatal("left a loop file, a loop device or a filesystem behind")
	}
}

// losetup falls back to buffered I/O without saying so when the root cannot serve direct I/O; the volume
// filesystem must not then run on it.
func TestALoopDeviceWithoutDirectIOIsRefusedAndDetached(t *testing.T) {
	server := newLoopServer()
	server.noDirectIO = true
	_, err := server.volumes().Install(ctx, Choice{})
	if err == nil || !strings.Contains(err.Error(), "direct I/O is off (loop/dio is 0)") {
		t.Fatalf("error %v", err)
	}
	ran := server.mutations()
	if len(server.loops) != 0 || formats(ran) != 0 || slices.ContainsFunc(ran, func(c string) bool {
		return strings.HasPrefix(c, "mount")
	}) {
		t.Fatalf("formatted, mounted or left the loop device attached: %v", ran)
	}
}

// Running install again changes nothing: no new loop device, no format, no file written.
func TestASecondInstallChangesNothing(t *testing.T) {
	for name, server := range map[string]*fakeServer{"loop": newLoopServer(), "device": newDeviceServer()} {
		t.Run(name, func(t *testing.T) {
			choice := Choice{}
			if name == "device" {
				choice.Device = testDevice
			}
			volumes := server.volumes()
			if installed, err := volumes.Installed(ctx, choice); err != nil || installed {
				t.Fatalf("installed before install: %v", err)
			}
			if _, err := volumes.Install(ctx, choice); err != nil {
				t.Fatal(err)
			}
			if installed, err := volumes.Installed(ctx, choice); err != nil || !installed {
				t.Fatalf("not installed after install: %v", err)
			}
			server.mutations()
			if _, err := volumes.Install(ctx, choice); err != nil {
				t.Fatal(err)
			}
			for _, command := range server.mutations() {
				// What is already so is written again: the preallocation, discard off, the unit started.
				if !strings.HasPrefix(command, "allocate") && !strings.HasPrefix(command, "no discard") &&
					command != "systemctl enable --now "+UnitName {
					t.Errorf("a second install ran %q", command)
				}
			}
		})
	}
}

// A named device that holds a partition table or a filesystem is refused without --wipe-volume-device, and erased
// with it.
func TestADeviceWithASignatureIsErasedOnlyWithTheWipeFlag(t *testing.T) {
	held := []Signature{{Type: "gpt"}, {Type: "ext4", Label: "data"}}
	server := newDeviceServer(held...)
	_, err := server.volumes().Install(ctx, Choice{Device: testDevice})
	if err == nil || !strings.Contains(err.Error(), testDevice+" holds gpt, ext4: erase it with --wipe-volume-device") {
		t.Fatalf("error %v", err)
	}
	if formats(server.mutations()) != 0 || !slices.Equal(server.signatures[testDevice], held) {
		t.Fatal("formatted a device that holds a filesystem without the wipe flag")
	}
	if _, err := server.volumes().Install(ctx, Choice{Device: testDevice, WipeDevice: true}); err != nil {
		t.Fatal(err)
	}
	ran := server.mutations()
	wipe, format := slices.Index(ran, "wipefs --all "+testDevice), slices.Index(ran,
		"mkfs.xfs -q -f -K -m crc=1,reflink=1 -L fastploy-vol "+testDevice)
	if wipe < 0 || format < wipe || server.mounts[server.paths.Mount] != "259:1" {
		t.Fatalf("ran %v", ran)
	}
}

// Uninstall without --erase-data keeps the filesystem; installing again, even with the wipe flag still in
// install.json, keeps it with its data.
func TestTheVolumeFilesystemIsNeverFormattedAgain(t *testing.T) {
	server := newDeviceServer()
	volumes := server.volumes()
	choice := Choice{Device: testDevice, WipeDevice: true}
	if _, err := volumes.Install(ctx, choice); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Uninstall(ctx, false); err != nil {
		t.Fatal(err)
	}
	server.mutations()
	detail, err := volumes.Install(ctx, choice)
	if err != nil || !strings.Contains(detail, "kept with its data") || formats(server.mutations()) != 0 {
		t.Fatalf("detail %q: %v", detail, err)
	}
}

// Once made, a device that lost the filesystem is not made again empty under its volumes, whatever the wipe flag.
func TestRepairRefusesADeviceThatLostTheFilesystem(t *testing.T) {
	server := newDeviceServer()
	volumes := server.volumes()
	choice := Choice{Device: testDevice, WipeDevice: true}
	if _, err := volumes.Install(ctx, choice); err != nil {
		t.Fatal(err)
	}
	delete(server.mounts, server.paths.Mount)
	server.signatures[testDevice] = []Signature{{Type: "ext4"}}
	if _, err := volumes.Install(ctx, choice); err == nil || !strings.Contains(err.Error(), "no longer holds the volume "+
		"filesystem (ext4): it is never made again") {
		t.Fatalf("error %v", err)
	}
	delete(server.signatures, testDevice)
	if _, err := volumes.Install(ctx, choice); err == nil || formats(server.mutations()) != 1 {
		t.Fatalf("made the filesystem again on an emptied device: %v", err)
	}
}

func TestRepairRefusesALoopFileThatIsGone(t *testing.T) {
	server := newLoopServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Remove(ctx, false); err != nil {
		t.Fatal(err)
	}
	_ = server.volumes().writeRecord(Choice{}, phaseMade)
	_ = server.Remove(server.paths.LoopFile)
	server.mutations()
	if _, err := volumes.Install(ctx, Choice{}); err == nil || !strings.Contains(err.Error(), "is gone with the volumes") {
		t.Fatalf("error %v", err)
	}
	if len(server.sizes) != 0 || formats(server.mutations()) != 0 {
		t.Fatal("made a new loop file under the volumes the old one held")
	}
}

// An install interrupted between its loop file and its filesystem leaves an empty loop file: running it again
// formats that, since it holds nothing and the filesystem was never made.
func TestAnInterruptedInstallFinishesOnItsOwnEmptyLoopFile(t *testing.T) {
	server := newLoopServer()
	server.directories["/var/lib/fastploy"] = true
	if err := server.Allocate(server.paths.LoopFile, 30*GiB); err != nil {
		t.Fatal(err)
	}
	server.mutations()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if ran := server.mutations(); formats(ran) != 1 || server.sizes[server.paths.LoopFile] != 30*GiB {
		t.Fatalf("ran %v", ran)
	}
}

func TestALoopFileHoldingAnotherFilesystemIsRefused(t *testing.T) {
	server := newLoopServer()
	server.directories["/var/lib/fastploy"] = true
	_ = server.Allocate(server.paths.LoopFile, 30*GiB)
	server.signatures[server.paths.LoopFile] = []Signature{{Type: "ext4"}}
	_, err := server.volumes().Install(ctx, Choice{WipeDevice: true})
	if err == nil || !strings.Contains(err.Error(), "a loop file holds ext4") || formats(server.mutations()) != 0 {
		t.Fatalf("error %v", err)
	}
}

func TestMovingTheFilesystemToAnotherDeviceNeedsAnErase(t *testing.T) {
	server := newDeviceServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	_, err := server.volumes().Install(ctx, Choice{Device: testDevice})
	if err == nil || !strings.Contains(err.Error(), "the volume filesystem is on a loop file: to move it, uninstall "+
		"with --erase-data first") {
		t.Fatalf("error %v", err)
	}
}

// fastploy-volumes.service at boot: the loop file attached again, with any hole a trim punched in it filled first,
// and the filesystem mounted; it never formats.
func TestBootAttachesRefillsAndMounts(t *testing.T) {
	server := newLoopServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	// A reboot: no loop device, nothing mounted; and a trim that punched 5 GiB out of the loop file.
	server.loops, server.mounts = map[string]*fakeLoop{}, map[string]string{}
	server.allocated[server.paths.LoopFile] -= 5 * GiB
	server.root.FreeBytes += 5 * GiB
	server.mutations()
	if err := volumes.Boot(ctx); err != nil {
		t.Fatal(err)
	}
	ran := server.mutations()
	if server.allocated[server.paths.LoopFile] != server.sizes[server.paths.LoopFile] || formats(ran) != 0 ||
		server.mounts[server.paths.Mount] == "" {
		t.Fatalf("ran %v", ran)
	}
	server.signatures[server.paths.LoopFile] = nil
	server.mounts = map[string]string{}
	if err := volumes.Boot(ctx); err == nil || !strings.Contains(err.Error(), "does not hold the volume filesystem") {
		t.Fatalf("error %v", err)
	}
}

func TestBootWithoutAFilesystemSaysSo(t *testing.T) {
	if err := newLoopServer().volumes().Boot(ctx); err != ErrNotMade {
		t.Fatalf("error %v", err)
	}
}

func TestAnotherFilesystemOnTheMountPointIsRefused(t *testing.T) {
	server := newDeviceServer()
	server.mounts[server.paths.Mount] = "8:32"
	_, err := server.volumes().Install(ctx, Choice{Device: testDevice})
	if err == nil || !strings.Contains(err.Error(), "holds another filesystem (8:32)") {
		t.Fatalf("error %v", err)
	}
}

// Installed is false whenever any part drifted, so install puts it back.
func TestInstalledSeesEachDrift(t *testing.T) {
	drifts := map[string]func(*fakeServer){
		"unmounted":     func(h *fakeServer) { delete(h.mounts, h.paths.Mount) },
		"unit disabled": func(h *fakeServer) { delete(h.enabled, UnitName) },
		"unit failed":   func(h *fakeServer) { delete(h.active, UnitName) },
		"unit changed":  func(h *fakeServer) { h.files[h.paths.Units+"/"+UnitName] = "x" },
		"unit removed":  func(h *fakeServer) { delete(h.files, h.paths.Units+"/"+UnitName) },
		"no direct I/O": func(h *fakeServer) {
			for _, loop := range h.loops {
				loop.dio = false
			}
		},
	}
	for name, drift := range drifts {
		t.Run(name, func(t *testing.T) {
			server := newLoopServer()
			if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
				t.Fatal(err)
			}
			drift(server)
			if installed, err := server.volumes().Installed(ctx, Choice{}); err != nil || installed {
				t.Fatalf("installed after the drift: %v", err)
			}
		})
	}
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if installed, _ := server.volumes().Installed(ctx, Choice{Builds: true}); installed {
		t.Fatal("installed for another role")
	}
}

func TestUninstallUnmountsAndErasesOnlyWhenAsked(t *testing.T) {
	server := newLoopServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Uninstall(ctx, false); err != nil {
		t.Fatal(err)
	}
	if len(server.mounts) != 0 || len(server.loops) != 0 || server.sizes[server.paths.LoopFile] == 0 {
		t.Fatalf("mounts %v, loops %v, loop file %d", server.mounts, server.loops, server.sizes[server.paths.LoopFile])
	}
	for path, content := range server.files {
		// Only the record that the filesystem is kept, which the next install and a later erase read.
		if path != server.paths.State || !strings.Contains(content, `"phase": "kept"`) {
			t.Errorf("uninstall left %s", path)
		}
	}
	if server.enabled[UnitName] {
		t.Fatal("the unit is still enabled")
	}
	// --erase-data later erases the kept loop file, says so, and leaves no record.
	detail, err := volumes.Uninstall(ctx, true)
	if err != nil || len(server.sizes) != 0 || detail != "The loop file /var/lib/fastploy/volumes.img is erased." {
		t.Fatalf("the loop file is still there: %q, %v", detail, err)
	}
	if len(server.files) != 0 {
		t.Fatalf("left %v", server.files)
	}
	// An erase with nothing recorded and nothing to erase says so.
	if detail, err := volumes.Uninstall(ctx, true); err != nil || detail != "Nothing was erased: this Server has no "+
		"volume filesystem." {
		t.Fatalf("%q, %v", detail, err)
	}
}

// The volumes' images attached from another mount namespace hold the volume filesystem, and the loop file's disk space,
// after it is unmounted here: the erase detaches them, and only them.
func TestEraseDetachesTheLoopsOfTheVolumesImages(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	filesystem := server.mounts[server.paths.Mount]
	server.loops["/dev/loop10"] = &fakeLoop{file: "/v/a.img", backing: filesystem}
	server.loops["/dev/loop11"] = &fakeLoop{file: "/v/b.img", backing: filesystem}
	server.loops["/dev/loop12"] = &fakeLoop{file: "/srv/other.img", backing: "8:1"}
	if _, err := server.volumes().Uninstall(ctx, true); err != nil {
		t.Fatal(err)
	}
	if left := slices.Sorted(maps.Keys(server.loops)); !slices.Equal(left, []string{"/dev/loop12"}) {
		t.Fatalf("loops left %v", left)
	}
}

func TestEraseWipesOnlyADeviceThatHoldsTheVolumeFilesystem(t *testing.T) {
	server := newDeviceServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{Device: testDevice}); err != nil {
		t.Fatal(err)
	}
	if _, err := volumes.Uninstall(ctx, true); err != nil || len(server.signatures[testDevice]) != 0 {
		t.Fatalf("signatures %v: %v", server.signatures[testDevice], err)
	}
	server = newDeviceServer()
	volumes = server.volumes()
	if _, err := volumes.Install(ctx, Choice{Device: testDevice}); err != nil {
		t.Fatal(err)
	}
	server.signatures[testDevice] = []Signature{{Type: "ext4", Label: "reused"}}
	if _, err := volumes.Uninstall(ctx, true); err != nil || len(server.signatures[testDevice]) != 1 {
		t.Fatalf("wiped a device reused since: %v", err)
	}
}

func TestUninstallStopsAtABusyFilesystem(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	server.busy = true
	if _, err := server.volumes().Uninstall(ctx, true); err == nil || server.sizes[server.paths.LoopFile] == 0 {
		t.Fatalf("erased a busy filesystem: %v", err)
	}
}

// At boot udev may link the named device after the unit starts: boot waits for it, up to DeviceWait.
func TestBootWaitsForTheNamedDevice(t *testing.T) {
	server := newDeviceServer()
	volumes := server.volumes()
	if _, err := volumes.Install(ctx, Choice{Device: testDevice}); err != nil {
		t.Fatal(err)
	}
	server.mounts = map[string]string{}
	delete(server.numbers, testDevice)
	if err := volumes.Boot(ctx); err == nil {
		t.Fatal("booted without the device")
	}
	volumes.DeviceWait = 5 * time.Second
	server.linkAfter, server.linkNumber = 1, "259:1"
	if err := volumes.Boot(ctx); err != nil || server.mounts[server.paths.Mount] != "259:1" {
		t.Fatalf("mounts %v: %v", server.mounts, err)
	}
}
