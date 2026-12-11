//go:build integration && linux

package install

import (
	"context"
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
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// startedWith is where the stand-in for containerd writes whether the firewall's rules were live when it started.
const startedWith = "/run/fastploy-test-containerd"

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

// testBootRecovery runs on the installed Server. It stops the units and takes apart what they set up, as a shutdown
// does, then starts them in one transaction, as a boot does, while a file each needs is missing.
func testBootRecovery(t *testing.T) {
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

	needed := []string{"/etc/fastploy/firewall.json", mesh.SystemPaths().Key, volumes.SystemPaths().State}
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
	oneshots := "fastploy-firewall.service fastploy-mesh.service fastploy-volumes.service"
	sh(t, "systemctl stop "+fpruntime.Unit+" fastploy-agent.service "+oneshots+" && nft destroy table inet fastploy && "+
		"ip link delete wg0 && umount /var/lib/fastploy/volumes && rm "+startedWith)
	take(needed...)
	if output, err := exec.Command("sh", "-c", "systemctl start "+fpruntime.Unit+" "+oneshots).CombinedOutput(); err == nil {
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
		t.Fatal("the firewall's unit started without its state")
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
