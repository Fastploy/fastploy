//go:build integration && linux

// This test installs, installs again, repairs and uninstalls steps 1 to 7 and 12 on the real Server it runs on, as
// root with systemd, in a throwaway Incus guest (the go-integration job). The packages come from Ubuntu's archive, the
// sysctls and the firewall's table are the kernel's, the units are
// systemd's, and the volume filesystem is made on a named device: a loop device over a sparse file, linked in
// /dev/disk/by-id/, since the guest's root is too small for loop mode (package volumes' tests make loop files).
// The control plane is the loopback stand-in of install_test.go; the preflight is the passing fake, since the guest
// is smaller than the preflight allows (preflight_integration_test.go reads the real one); and `run` is a stand-in
// (TestMain) that records a session at once, since a real session needs a gateway (the contract run proves that).
// Step 8 is install_test.go's stand-in too: package runtime's integration tests run containerd from the guest's
// programs, and
// uninstalling the real one here would take those programs from under them.
package install

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/mesh"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/update"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// TestMain lets this test binary stand in for /usr/local/bin/fastploy-agent: a copy of it is what install puts there,
// so the units start a binary whose /proc/<pid>/exe is the installed one, as the real Agent's is. `run` applies the
// Compute's lockdown and records a session in its runtime directory, as the real Agent does at its welcome, runs the
// Replica a boot test left (replicaStandIn), and waits;
// `boot firewall`, `firewall check` and `boot volumes` run the Agent's own code. With containerd's arguments it stands
// in for containerd.
func TestMain(m *testing.M) {
	ctx := context.Background()
	switch strings.Join(os.Args[1:], " ") {
	case "--config " + fpruntime.SystemInstallPaths().Config:
		exitOn(containerdStandIn(ctx))
	case "firewall check":
		_, err := firewall.Check(ctx, hostpolicy.SystemHost())
		if err != nil {
			err = fmt.Errorf("the Apps wait for the firewall: %w", err)
		}
		exitOn(err)
	case "run":
		if err := firewall.ApplySecurity(ctx, hostpolicy.SystemHost(), hostpolicy.Desired{Revision: "r1",
			Lockdown: hostpolicy.LockdownStandard}); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if err := os.WriteFile(SessionFile, []byte("stand-in\n"), 0o600); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		go replicaStandIn(ctx)
		// Waits as the Agent does, until systemd stops it. An empty select would be a deadlock the runtime ends, and
		// with it the unit's runtime directory, session file included.
		stop := make(chan os.Signal, 1)
		signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT)
		<-stop
		os.Exit(0)
	case "boot firewall":
		exitOn(firewall.Boot(ctx, hostpolicy.SystemHost()))
	case "boot volumes":
		exitOn(volumes.System().Boot(ctx))
	case "boot mesh":
		wg0, closeMesh, err := mesh.Open(false)
		if err == nil {
			err = wg0.Boot(ctx)
			_ = closeMesh()
		}
		exitOn(err)
	}
	os.Exit(m.Run())
}

func exitOn(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(0)
}

// standIn is a copy of this test binary, which TestMain makes the Agent's commands.
func standIn(t *testing.T) string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	binary, err := os.ReadFile(self)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "fastploy-agent")
	if err := os.WriteFile(path, binary, 0o755); err != nil {
		t.Fatal(err)
	}
	return path
}

func sh(t *testing.T, command string) string {
	t.Helper()
	output, err := exec.Command("sh", "-c", command).CombinedOutput()
	if err != nil {
		t.Fatalf("%s: %v\n%s", command, err, output)
	}
	return strings.TrimSpace(string(output))
}

// snapshot is everything install leaves on the Server, with each file's modification time, so a rewrite of the same
// content shows, and the Agent's process, so a restart shows.
func snapshot(t *testing.T, paths Paths) string {
	t.Helper()
	lines := []string{}
	for _, path := range []string{paths.Binary, paths.Unit, paths.Sysctl, paths.Updates, paths.Agent + "/install.json",
		paths.Identity + "/server.json", "/etc/fastploy/firewall.nft", "/etc/fastploy/firewall.json",
		"/etc/systemd/system/fastploy-firewall.service", "/etc/nftables.conf", "/etc/fastploy/volumes.json",
		"/etc/systemd/system/fastploy-volumes.service", "/etc/systemd/system/" + meshUnit, update.UnitPath,
		"/etc/systemd/system/" + update.BootUnitName} {
		content, err := os.ReadFile(path)
		info, statErr := os.Stat(path)
		if err != nil || statErr != nil {
			lines = append(lines, path+" missing")
			continue
		}
		sum := sha256.Sum256(content)
		lines = append(lines, fmt.Sprintf("%s %s %s", path, hex.EncodeToString(sum[:8]), info.ModTime().Format("15:04:05.000000000")))
	}
	lines = append(lines,
		sh(t, "systemctl show -p MainPID,ActiveState fastploy-agent.service | tr '\\n' ' '"),
		sh(t, "systemctl is-enabled fastploy-agent.service fastploy-firewall.service fastploy-volumes.service "+
			update.BootUnitName+" | tr '\\n' ' '"),
		sh(t, "findmnt --noheadings --output MAJ:MIN,FSTYPE,OPTIONS /var/lib/fastploy/volumes"),
		sh(t, "sysctl -n fs.inotify.max_user_instances fs.inotify.max_user_watches net.ipv4.ip_forward | tr '\\n' ' '"),
		// -s leaves the counters' values out: a dropped packet is no change.
		sh(t, "nft -s list table inet fastploy | sha256sum"))
	return strings.Join(lines, "\n")
}

func TestStepsOnARealServer(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Fatal("this test needs root: run it in a T1 guest")
	}
	if _, err := os.Stat("/run/systemd/system"); err != nil {
		t.Fatal("this test needs systemd: run it in a T1 guest")
	}
	paths := SystemPaths()
	if _, err := os.Stat(paths.Data); err == nil {
		t.Fatalf("%s exists: run this test on a Server without Fastploy", paths.Data)
	}
	device := volumeDevice(t)
	bed := newTestBed(t)
	config := bed.config
	config.Host, config.Paths, config.Executable = hostpolicy.SystemHost(), paths, standIn(t)
	config.Firewall = SystemFirewall()
	system := volumes.System()
	config.Volumes = Volumes{Installed: system.Installed, Install: system.Install, Uninstall: system.Uninstall,
		Check: volumes.SystemImages(nil).Check}
	// wg0 on the Server's own paths, which `boot mesh` reads; the loopback control plane answers the facts report
	// with the first mesh document there, as the Agent would apply it.
	bed.plane.mesh = mesh.SystemPaths()
	config.Mesh = Mesh{Paths: mesh.SystemPaths(), Link: mesh.IPLink{Run: config.Host.Run}}
	config.Facts.Mesh = (&mesh.Mesh{Paths: mesh.SystemPaths()}).Facts
	config.Network = SystemNetwork(config.Host)
	config.Preflight = passingPreflight{device: true}
	config.Options.VolumeDevice, config.Options.WipeVolumeDevice = testVolumeDevice, true
	config.SessionTimeout, config.SessionPoll = 30*time.Second, 100*time.Millisecond
	config.Packages, config.CommandPoll, config.Clock = runPackages, time.Second, SystemClock
	// The guest holds the runtime binaries the runtime and registry packages' tests run after this one, where install
	// step 8 would put them: --erase-data keeps that one directory here.
	config.Erase.Directories = slices.DeleteFunc(slices.Clone(config.Erase.Directories),
		func(directory string) bool { return directory == "/usr/local/lib/fastploy" })
	t.Cleanup(func() {
		// With --erase-data, so a failed run leaves no kept record behind for the next one.
		erase := config
		erase.EraseData = true
		_ = RunUninstall(context.Background(), erase)
	})

	if err := RunInstall(ctx, config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	if _, err := identity.LoadServer(paths.Identity); err != nil {
		t.Fatal(err)
	}
	sh(t, "dpkg-query -W xfsprogs nftables ca-certificates unattended-upgrades apparmor")
	sh(t, "systemctl is-active fastploy-agent.service fastploy-firewall.service")
	if got := sh(t, "sysctl -n net.ipv4.ip_forward fs.inotify.max_user_watches | tr '\\n' ' '"); got != "1 524288" {
		t.Fatalf("sysctls %q", got)
	}
	sh(t, "nft list chain inet fastploy inbound")
	sh(t, "systemctl is-active fastploy-volumes.service fastploy-mesh.service && ip link show dev wg0")
	if got := sh(t, "ip -4 -o addr show dev fp0 | awk '{print $4}' | tr '\\n' ' '"); got != "10.42.4.1/32 10.42.4.2/32" {
		t.Fatalf("fp0 holds %q", got)
	}
	if got := sh(t, "findmnt --noheadings --output SOURCE,FSTYPE /var/lib/fastploy/volumes"); got != device+" xfs" {
		t.Fatalf("the volume filesystem is mounted as %q", got)
	}
	sh(t, "echo kept > /var/lib/fastploy/volumes/marker")

	// A second install changes nothing, down to a file's modification time and the Agent's process.
	installed := snapshot(t, paths)
	if err := RunInstall(ctx, config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	if again := snapshot(t, paths); again != installed {
		t.Fatalf("a second install changed the Server:\nbefore\n%s\nafter\n%s", installed, again)
	}

	// install.sh renames a newer binary into place and runs install from it: the Agent still running the older one
	// restarts, once.
	mainPID := func() string { return sh(t, "systemctl show --property MainPID --value fastploy-agent.service") }
	before := mainPID()
	sh(t, "cp "+paths.Binary+" "+paths.Binary+".new && echo newer >> "+paths.Binary+".new && mv -f "+paths.Binary+
		".new "+paths.Binary)
	newer := config
	newer.Executable = paths.Binary
	if err := RunInstall(ctx, newer); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	restarted := mainPID()
	if restarted == before || restarted == "0" {
		t.Fatalf("the Agent was not restarted on the newer binary: MainPID %s, then %s", before, restarted)
	}
	if err := RunInstall(ctx, newer); err != nil || mainPID() != restarted {
		t.Fatalf("a third install restarted the Agent again: %v", err)
	}

	// Repair puts back what drifted and keeps the identity.
	sh(t, "rm "+paths.Sysctl+" && sysctl -q -w net.ipv4.ip_forward=0 && nft destroy table inet fastploy && "+
		"systemctl stop fastploy-agent.service && umount /var/lib/fastploy/volumes")
	if err := RunRepair(ctx, config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	sh(t, "systemctl is-active fastploy-agent.service && nft list chain inet fastploy inbound >/dev/null && "+
		"test \"$(sysctl -n net.ipv4.ip_forward)\" = 1 && test -f "+paths.Sysctl)
	// Repair mounted the filesystem again and never formatted it, though install.json still says it may wipe.
	if got := sh(t, "cat /var/lib/fastploy/volumes/marker"); got != "kept" {
		t.Fatalf("the marker reads %q", got)
	}
	if bed.plane.enrollments != 1 {
		t.Fatalf("enrolled %d times", bed.plane.enrollments)
	}

	t.Run("a boot whose units fail recovers", testBootRecovery)
	t.Run("a boot and a repair with damaged files recover", func(t *testing.T) { testBootWithDamagedFiles(t, config) })
	t.Run("a Replica with a Volume starts as soon as the volumes are mounted", testBootReplicaWithAVolume)

	if err := RunUninstall(ctx, config); err != nil {
		t.Fatal(err)
	}
	left := sh(t, "ls -d /var/lib/fastploy /var/lib/rancher /etc/fastploy /usr/local/bin/fastploy-agent /etc/systemd/system/fastploy-* "+
		paths.Sysctl+" "+paths.Updates+" 2>/dev/null; nft list tables | grep fastploy; ip -o link show dev wg0 2>/dev/null; ip -o link show dev fp0 2>/dev/null; true")
	// Only the record that the volume filesystem is kept, which a later --erase-data reads.
	if left != "/etc/fastploy" || !strings.Contains(sh(t, "ls /etc/fastploy; cat /etc/fastploy/volumes.json"),
		`"phase": "kept"`) || sh(t, "ls /etc/fastploy") != "volumes.json" {
		t.Fatalf("uninstall left:\n%s", left)
	}
	// Without --erase-data the device keeps the volume filesystem.
	if got := sh(t, "blkid -o value -s LABEL "+device); got != volumes.Label {
		t.Fatalf("the device's label is %q", got)
	}
	// A later uninstall with --erase-data erases the device the kept record names.
	erase := config
	erase.EraseData = true
	if err := RunUninstall(ctx, erase); err != nil {
		t.Fatal(err)
	}
	if got := sh(t, "blkid -p "+device+" || true; ls -d /etc/fastploy 2>/dev/null; true"); got != "" {
		t.Fatalf("the two-step erase left %s", got)
	}
}

// testVolumeDevice is the named device the test installs on: passingPreflight knows it.
const testVolumeDevice = "/dev/disk/by-id/nvme-data"

// volumeDevice links a loop device over a sparse 21 GiB file as testVolumeDevice, holding an ext4 filesystem that
// --wipe-volume-device allows install to erase.
func volumeDevice(t *testing.T) string {
	t.Helper()
	directory, err := os.MkdirTemp("/var/tmp", "fastploy-install-test-")
	if err != nil {
		t.Fatal(err)
	}
	device := sh(t, "truncate -s 21G "+directory+"/device.img && losetup --find --show "+directory+"/device.img")
	sh(t, "mkfs.ext4 -q "+device+" && mkdir -p /dev/disk/by-id && ln -sfn "+device+" "+testVolumeDevice)
	t.Cleanup(func() {
		_ = exec.Command("umount", "/var/lib/fastploy/volumes").Run()
		_ = os.Remove(testVolumeDevice)
		_ = exec.Command("losetup", "--detach", device).Run()
		_ = os.RemoveAll(directory)
	})
	return device
}
