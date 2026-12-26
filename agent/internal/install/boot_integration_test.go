//go:build integration && linux

package install

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/mesh"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

const (
	// startedWith is where the stand-in for containerd writes whether the firewall's rules were live when it started.
	startedWith = "/run/fastploy-test-containerd"
	// bootWorkloads is the directory of the workloads document the stand-in for the Agent runs, when a test wrote one.
	bootWorkloads = "/var/lib/fastploy/agent/boot-test"
	// replicaPhase is where the stand-in for the Agent writes the phase of that document's Replica.
	replicaPhase = "/run/fastploy-agent/replica"
	bootOneshots = "fastploy-firewall.service fastploy-mesh.service fastploy-volumes.service"
	firewallFile = "/etc/fastploy/firewall.json"
)

// containerdStandIn is what TestMain runs as containerd: ready at once, as the real one is, until systemd stops it.
func containerdStandIn(ctx context.Context) error {
	rules := "live"
	if _, err := firewall.Check(ctx, hostpolicy.SystemHost()); err != nil {
		rules = err.Error()
	}
	if err := os.WriteFile(startedWith, []byte(rules), 0o600); err != nil {
		return err
	}
	socket, err := net.DialUnix("unixgram", nil, &net.UnixAddr{Name: os.Getenv("NOTIFY_SOCKET"), Net: "unixgram"})
	if err != nil {
		return err
	}
	if _, err := socket.Write([]byte("READY=1")); err != nil {
		return err
	}
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM)
	<-stop
	return nil
}

// standInRuntime runs containers that do nothing until the Agent stops.
type standInRuntime struct{ fpruntime.Runtime }

func (standInRuntime) Healthy(context.Context) error                               { return nil }
func (standInRuntime) Pull(context.Context, string, *v1.RegistryCredential) error  { return nil }
func (standInRuntime) List(context.Context) ([]fpruntime.Container, error)         { return nil, nil }
func (standInRuntime) Create(context.Context, fpruntime.Create) error              { return nil }
func (standInRuntime) Remove(context.Context, string) error                        { return nil }
func (standInRuntime) Wait(context.Context, string) (<-chan fpruntime.Exit, error) { return nil, nil }
func (standInRuntime) Signal(context.Context, string, syscall.Signal) error        { return nil }
func (standInRuntime) Start(context.Context, string, func(string) error) (fpruntime.Started, error) {
	return fpruntime.Started{PID: os.Getpid()}, nil
}

// replicaStandIn runs the Replica of bootWorkloads as the Agent does, from the Agent's unit with its sandbox: on
// Fastploy's volumes and with the longest wait between tries, in a runtime that is a stand-in.
func replicaStandIn(ctx context.Context) {
	store := fpruntime.Store{Directory: bootWorkloads}
	if _, err := os.Stat(store.Path()); err != nil {
		return
	}
	images := volumes.SystemImages(nil)
	go images.Watch(ctx)
	changed := make(chan struct{}, 1)
	reconciler := &fpruntime.Reconciler{Runtime: standInRuntime{}, Store: store, Volumes: images,
		Logs:    fpruntime.Logs{Directory: filepath.Dir(replicaPhase) + "/logs"},
		Ports:   func(int) []int { return nil },
		Backoff: func(int) time.Duration { return 5 * time.Minute },
		OnChange: func(string) {
			select {
			case changed <- struct{}{}:
			default:
			}
		}}
	go func() { _ = reconciler.Run(ctx) }()
	for range changed {
		for _, container := range reconciler.Status().Containers {
			_ = os.WriteFile(replicaPhase, []byte(container.Phase), 0o600)
		}
	}
}

// eventually waits until the command succeeds.
func eventually(t *testing.T, what, command string) {
	t.Helper()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	deadline := time.After(90 * time.Second)
	for exec.Command("sh", "-c", command).Run() != nil {
		select {
		case <-deadline:
			units, _ := exec.Command("sh", "-c", "systemctl status --no-pager 'fastploy-*'").CombinedOutput()
			t.Fatalf("not in time: %s\n%s", what, units)
		case <-ticker.C:
		}
	}
}

// installContainerd puts the stand-in for containerd in place with its real unit, until the test ends.
func installContainerd(t *testing.T) {
	t.Helper()
	host := hostpolicy.SystemHost()
	directory, err := os.MkdirTemp("/var/tmp", "fastploy-boot-test-")
	if err != nil {
		t.Fatal(err)
	}
	// The runtime package's tests run containerd from its own directory.
	paths := fpruntime.SystemInstallPaths()
	paths.Binaries = filepath.Join(directory, "bin")
	t.Cleanup(func() {
		if err := fpruntime.Uninstall(context.Background(), host, paths); err != nil {
			t.Error(err)
		}
		_ = os.Remove(startedWith)
		_ = os.RemoveAll(directory)
	})
	for _, name := range fpruntime.Binaries {
		if err := host.WriteFile(filepath.Join(directory, name), []byte(name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	sh(t, "cp "+SystemPaths().Binary+" "+directory+"/containerd")
	if err := fpruntime.Install(ctx, host, paths, directory); err != nil {
		t.Fatal(err)
	}
}

// forgetStarts has systemd count no start from before, as after a boot: the tests start the units more often than its
// start limit allows a unit that keeps failing.
const forgetStarts = "systemctl reset-failed " + fpruntime.Unit + " fastploy-agent.service " + bootOneshots

// shutDown stops the units and takes apart what they set up, as a shutdown does.
func shutDown(t *testing.T) {
	t.Helper()
	sh(t, "systemctl stop "+fpruntime.Unit+" fastploy-agent.service "+bootOneshots+" && nft destroy table inet fastploy && "+
		"ip link delete wg0 && umount /var/lib/fastploy/volumes && rm "+startedWith+" && "+forgetStarts)
}

// boots starts the units in one transaction, as a boot does, and fails unless all come up at the first try, with
// containerd started under live rules.
func boots(t *testing.T) {
	t.Helper()
	if output, err := exec.Command("sh", "-c", "systemctl start "+fpruntime.Unit+" "+bootOneshots).CombinedOutput(); err != nil {
		messages, _ := exec.Command("journalctl", "--unit", "fastploy-*", "--lines", "30", "--no-pager", "--output",
			"cat").CombinedOutput()
		t.Fatalf("the boot failed: %s\n%s", output, messages)
	}
	if rules := sh(t, "cat "+startedWith); rules != "live" {
		t.Fatalf("containerd started while the rules were: %s", rules)
	}
	sh(t, "ip link show dev wg0 && mountpoint /var/lib/fastploy/volumes")
}

// testBootRecovery boots the installed Server while what each unit needs is missing.
func testBootRecovery(t *testing.T) {
	installContainerd(t)
	needed := []string{"/usr/sbin/nft", mesh.SystemPaths().Key, volumes.SystemPaths().State}
	take := func(files ...string) {
		for _, file := range files {
			sh(t, "mv "+file+" "+file+".away")
		}
	}
	give := func(files ...string) {
		for _, file := range files {
			sh(t, "! test -e "+file+".away || mv "+file+".away "+file)
		}
	}
	// A failed test's uninstall needs them too.
	t.Cleanup(func() { give(needed...) })
	shutDown(t)
	take(needed...)
	if output, err := exec.Command("sh", "-c", "systemctl start "+fpruntime.Unit+" "+bootOneshots).CombinedOutput(); err == nil {
		t.Fatalf("nothing failed: %s", output)
	}
	eventually(t, "a second try", "journalctl _SYSTEMD_UNIT="+fpruntime.Unit+" --output cat --no-pager | "+
		"grep -c 'the Apps wait for the firewall' | grep -qv '^[01]$'")
	if _, err := os.Stat(startedWith); err == nil {
		t.Fatal("containerd started without the firewall")
	}
	give(needed...)
	eventually(t, "containerd runs", "systemctl is-active "+fpruntime.Unit)
	eventually(t, "wg0 is up", "systemctl is-active fastploy-mesh.service && ip link show dev wg0")
	eventually(t, "the volumes are mounted", "systemctl is-active fastploy-volumes.service && "+
		"mountpoint /var/lib/fastploy/volumes")
	if rules := sh(t, "cat "+startedWith); rules != "live" {
		t.Fatalf("containerd started while the rules were: %s", rules)
	}

	// The opposite: whatever happens to the firewall's unit, what runs keeps running.
	containerd := func() string { return sh(t, "systemctl show --property MainPID --value "+fpruntime.Unit) }
	running := containerd()
	sh(t, "systemctl restart fastploy-firewall.service")
	take(needed[0])
	if exec.Command("systemctl", "restart", "fastploy-firewall.service").Run() == nil {
		t.Fatal("the firewall's unit started without nftables")
	}
	give(needed[0])
	sh(t, "systemctl start fastploy-firewall.service && systemctl stop fastploy-firewall.service && "+
		"systemctl start fastploy-firewall.service")
	if now := containerd(); now != running || running == "0" {
		t.Fatalf("the firewall's unit restarted containerd: MainPID %s, then %s", running, now)
	}

	// Rules flushed while the unit counts as active: containerd, once it crashed, waits for them.
	sh(t, "nft destroy table inet fastploy && rm "+startedWith+" && systemctl kill --kill-whom=main --signal=SIGKILL "+
		fpruntime.Unit)
	eventually(t, "containerd tried to start again", "test $(systemctl show --property NRestarts --value "+
		fpruntime.Unit+") -ge 2")
	if _, err := os.Stat(startedWith); err == nil {
		t.Fatal("containerd started without the firewall's rules")
	}
	sh(t, "systemctl restart fastploy-firewall.service")
	eventually(t, "containerd runs again", "systemctl is-active "+fpruntime.Unit)
	if rules := strings.TrimSpace(sh(t, "cat "+startedWith)); rules != "live" {
		t.Fatalf("containerd started again while the rules were: %s", rules)
	}
	sh(t, "systemctl start fastploy-agent.service")
}

// testBootWithDamagedFiles boots and repairs the installed Server with what a power cut or a failing disk leaves of the
// files its units read: nothing, a part, or zeros.
func testBootWithDamagedFiles(t *testing.T, config Config) {
	installContainerd(t)
	sh(t, "systemctl start "+fpruntime.Unit)
	all := []string{firewallFile, mesh.SystemPaths().State, mesh.SystemPaths().Key, volumes.SystemPaths().State}
	const garbage = "head --bytes 512 /dev/zero >"
	for name, damage := range map[string]string{"empty": ": >", "truncated": "truncate --size 20 ", "garbage": garbage} {
		t.Run(name, func(t *testing.T) {
			// A failed try leaves nothing the next one, and the uninstall, could not read.
			t.Cleanup(func() {
				if t.Failed() {
					_ = RunRepair(context.Background(), config)
				}
			})
			damaged := func(files ...string) {
				for _, file := range files {
					sh(t, damage+file)
				}
			}
			// The firewall's state alone: the mesh document still names the container network.
			shutDown(t)
			damaged(firewallFile)
			boots(t)
			state := rebuiltState(t)
			if state.Network.ContainerSubnet != testSubnet {
				t.Errorf("the container network is %q", state.Network.ContainerSubnet)
			}
			sh(t, "test -e "+firewallFile+".damaged")
			inbound := sh(t, "nft list chain inet fastploy inbound")
			if !strings.Contains(inbound, "tcp dport 22 accept") || !strings.Contains(inbound, "udp dport 51820 accept") ||
				strings.Contains(inbound, "dport 80 ") || strings.Contains(inbound, "dport 443 ") {
				t.Errorf("the rebuilt lockdown:\n%s", inbound)
			}

			shutDown(t)
			damaged(all...)
			boots(t)
			rebuiltState(t)
			if marker := sh(t, "cat /var/lib/fastploy/volumes/marker"); marker != "kept" {
				t.Errorf("the volumes' marker reads %q", marker)
			}

			// The rules arrive, as the control plane sends them once the Agent connects; then everything breaks while
			// the Server runs.
			sh(t, "systemctl start fastploy-agent.service")
			eventually(t, "the control plane's rules apply", "grep -q '\"r1\"' "+firewallFile)
			for _, files := range [][]string{all, {firewallFile, config.optionsFile()}} {
				damaged(files...)
				if err := RunRepair(ctx, config); err != nil {
					t.Fatalf("repair with %v damaged: %v", files, err)
				}
			}
			if lockdown, err := firewall.Check(ctx, hostpolicy.SystemHost()); err != nil || lockdown != hostpolicy.LockdownStandard {
				t.Errorf("after the repair: %q, %v", lockdown, err)
			}
			if marker := sh(t, "cat /var/lib/fastploy/volumes/marker"); marker != "kept" {
				t.Errorf("after the repair the volumes' marker reads %q", marker)
			}
		})
	}
	sh(t, forgetStarts+" && systemctl restart fastploy-agent.service")
}

// rebuiltState is the state of a firewall the Agent rebuilt by itself, and fails for any other.
func rebuiltState(t *testing.T) firewall.State {
	t.Helper()
	if lockdown, err := firewall.Check(ctx, hostpolicy.SystemHost()); err != nil || lockdown != hostpolicy.LockdownStandard {
		t.Fatalf("the Server is not locked down: %q, %v", lockdown, err)
	}
	if !firewall.Lost(hostpolicy.SystemHost()) {
		t.Error("the control plane is not told that the Server lost its rules")
	}
	var state firewall.State
	if err := json.Unmarshal([]byte(sh(t, "cat "+firewallFile)), &state); err != nil {
		t.Fatal(err)
	}
	return state
}

// testBootReplicaWithAVolume boots while the volume filesystem cannot be mounted: the Agent's Replica with a Volume
// fails, with five minutes until its next try, and runs as soon as the unit's retry mounts the filesystem.
func testBootReplicaWithAVolume(t *testing.T) {
	// On a Server systemd has made the root mount shared, so the host's later mounts reach a unit with a mount
	// namespace of its own, as the Agent's. In a container systemd leaves that to the container's manager.
	if !strings.Contains(sh(t, "findmnt --noheadings --output PROPAGATION /"), "shared") {
		sh(t, "mount --make-shared /")
		t.Cleanup(func() { sh(t, "mount --make-private /") })
	}
	const volume = "vol-boot-test"
	images := volumes.SystemImages(nil)
	if outcome := images.Executors()[v1.KindVolumeCreate](ctx, v1.Work{}, &v1.VolumeCreate{Volume: volume,
		SizeBytes: 1 << 30}); outcome.State != v1.ResultSucceeded {
		t.Fatalf("the volume: %+v", outcome)
	}
	record := volumes.SystemPaths().State
	t.Cleanup(func() {
		sh(t, "! test -e "+record+".away || mv "+record+".away "+record)
		sh(t, "systemctl stop fastploy-agent.service && "+forgetStarts+" && rm -rf "+bootWorkloads+
			" && systemctl start fastploy-volumes.service")
		if err := images.Unstage(context.Background(), volume); err != nil {
			t.Error(err)
		}
		images.Executors()[v1.KindVolumeDelete](context.Background(), v1.Work{}, &v1.VolumeDelete{Volume: volume})
		sh(t, "systemctl start fastploy-agent.service")
	})
	document := v1.WorkloadsDesired{Replicas: []v1.Replica{{ID: "r-boot-test", App: "a", Environment: "e",
		Role: v1.RoleApp, Priority: v1.PriorityProduction, State: v1.ReplicaRun,
		Spec: v1.RuntimeSpec{Image: "example.com/app@sha256:" + strings.Repeat("0", 64), GracePeriodSeconds: 1,
			Volumes: []v1.VolumeMount{{Volume: volume, Path: "/data"}}}}}}
	if err := (fpruntime.Store{Directory: bootWorkloads}).Save(fpruntime.Applied{Revision: "1", Document: document}); err != nil {
		t.Fatal(err)
	}
	sh(t, "systemctl stop fastploy-agent.service fastploy-volumes.service && umount /var/lib/fastploy/volumes && "+
		"mv "+record+" "+record+".away && "+forgetStarts)
	if exec.Command("systemctl", "start", "fastploy-volumes.service").Run() == nil {
		t.Fatal("the volumes' unit started without its record")
	}
	sh(t, "systemctl start fastploy-agent.service")
	eventually(t, "the Replica waits", "grep -qx "+v1.PhaseBackoff+" "+replicaPhase)
	sh(t, "mv "+record+".away "+record)
	eventually(t, "the volumes are mounted", "mountpoint /var/lib/fastploy/volumes")
	mounted := time.Now()
	eventually(t, "the Replica runs", "grep -qx "+v1.PhaseRunning+" "+replicaPhase)
	t.Logf("the Replica ran %s after the mount was seen", time.Since(mounted).Round(time.Millisecond))
}
