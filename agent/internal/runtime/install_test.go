package runtime

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// fakeHost is a Server as install step 8 sees it: its files, and the commands run, with the unit active once started.
type fakeHost struct {
	files  map[string]string
	ran    []string
	active bool
}

func (h *fakeHost) ReadFile(path string) ([]byte, error) {
	content, ok := h.files[path]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return []byte(content), nil
}

func (h *fakeHost) Stat(path string) (fs.FileInfo, error) {
	if _, ok := h.files[path]; !ok {
		return nil, fs.ErrNotExist
	}
	return nil, nil
}

func (h *fakeHost) Glob(string) ([]string, error)       { return nil, nil }
func (h *fakeHost) DiskUsedPercent(string) (int, error) { return 0, nil }

func (h *fakeHost) WriteFile(path string, content []byte, _ os.FileMode) error {
	h.ran = append(h.ran, "write "+path)
	h.files[path] = string(content)
	return nil
}

func (h *fakeHost) Remove(path string) error {
	delete(h.files, path)
	return nil
}

func (h *fakeHost) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	command := strings.Join(append([]string{name}, args...), " ")
	switch {
	case command == "systemctl is-active "+Unit:
		if h.active {
			return []byte("active\n"), nil
		}
		return []byte("inactive\n"), nil
	case strings.HasPrefix(command, "systemctl enable --now "), strings.HasPrefix(command, "systemctl restart "):
		h.active = true
	}
	h.ran = append(h.ran, command)
	return nil, nil
}

func testInstallPaths(t *testing.T) InstallPaths {
	return InstallPaths{Agent: SystemInstallPaths().Agent, Binaries: "/usr/local/lib/fastploy/bin",
		Config: "/etc/fastploy/containerd/config.toml", Unit: "/etc/systemd/system/" + Unit, Root: "/var/lib/fastploy/containerd", State: "/run/fastploy/containerd",
		Socket: "/run/fastploy/containerd.sock", Cgroups: t.TempDir(), Runc: "/run/fastploy/runc",
		Kept: SystemInstallPaths().Kept}
}

// bundleSource is a Server bundle's directory holding the runtime's programs, as version says.
func bundleSource(h *fakeHost, directory, version string) {
	for _, name := range Binaries {
		h.files[filepath.Join(directory, name)] = name + " " + version
	}
}

func TestInstallPutsTheBundlesProgramsInPlaceAndUpgradeReplacesThem(t *testing.T) {
	ctx := context.Background()
	h, paths := &fakeHost{files: map[string]string{}}, testInstallPaths(t)
	bundleSource(h, "/bundle/1", "v1")

	// Before step 8, a bundle changes nothing.
	if changed, err := Upgrade(ctx, h, paths, "/bundle/1"); err != nil || changed || len(h.ran) != 0 {
		t.Fatalf("upgrade before step 8 ran %v: %v", h.ran, err)
	}
	if err := Install(ctx, h, paths, "/bundle/1"); err != nil {
		t.Fatal(err)
	}
	if h.files["/usr/local/lib/fastploy/bin/runc"] != "runc v1" ||
		!strings.Contains(h.files[paths.Config], `address = "/run/fastploy/containerd.sock"`) ||
		!strings.Contains(h.files[paths.Unit], "KillMode=process\n") {
		t.Fatalf("files %v", h.files)
	}
	if installed, err := Installed(ctx, h, paths, "/bundle/1"); err != nil || !installed {
		t.Fatalf("installed %v %v", installed, err)
	}

	// The same bundle again changes nothing.
	h.ran = nil
	if changed, err := Upgrade(ctx, h, paths, "/bundle/1"); err != nil || changed || len(h.ran) != 0 {
		t.Fatalf("upgrade with the same programs ran %v: %v", h.ran, err)
	}

	// A bundle whose containerd differs replaces it and restarts containerd alone.
	bundleSource(h, "/bundle/2", "v1")
	h.files["/bundle/2/containerd"] = "containerd v2"
	if changed, err := Upgrade(ctx, h, paths, "/bundle/2"); err != nil || !changed {
		t.Fatalf("upgrade changed %v: %v", changed, err)
	}
	if h.files["/usr/local/lib/fastploy/bin/containerd"] != "containerd v2" ||
		!slices.Contains(h.ran, "systemctl restart "+Unit) ||
		slices.Contains(h.ran, "write /usr/local/lib/fastploy/bin/runc") {
		t.Fatalf("ran %v", h.ran)
	}
}

// A unit that required the firewall's would stay down after a boot whose firewall failed once, and stop with it
// (testBootRecovery, package install, on a real systemd).
func TestContainerdStartsOnlyWhileTheFirewallsRulesAreLive(t *testing.T) {
	unit := SystemInstallPaths().unit()
	for _, setting := range []string{"Requires=", "Requisite=", "BindsTo=", "PartOf="} {
		if strings.Contains(unit, setting) {
			t.Fatalf("the unit follows another's failures (%s):\n%s", setting, unit)
		}
	}
	// Without a "-", a check that fails keeps containerd from starting.
	check := strings.Index(unit, "ExecStartPre=/usr/local/bin/fastploy-agent firewall check\n")
	if check < 0 || check > strings.Index(unit, "ExecStart=") || !strings.Contains(unit, "Restart=always\n") {
		t.Fatalf("the unit does not check the firewall until it works:\n%s", unit)
	}
}

func TestUninstallRemovesTheProgramsTheStateAndRuncsDirectory(t *testing.T) {
	ctx := context.Background()
	h, paths := &fakeHost{files: map[string]string{"/proc/self/mounts": "overlay /run/fastploy/containerd/io.containerd.runtime.v2.task/fastploy/r-web1/rootfs overlay rw 0 0\n"}},
		testInstallPaths(t)
	bundleSource(h, "/bundle/1", "v1")
	if err := Install(ctx, h, paths, "/bundle/1"); err != nil {
		t.Fatal(err)
	}
	h.ran = nil
	if err := Uninstall(ctx, h, paths); err != nil {
		t.Fatal(err)
	}
	if kill, err := os.ReadFile(filepath.Join(paths.Cgroups, "cgroup.kill")); err != nil || string(kill) != "1" {
		t.Fatalf("cgroup.kill %q %v", kill, err)
	}
	for _, command := range []string{
		"umount -l /run/fastploy/containerd/io.containerd.runtime.v2.task/fastploy/r-web1/rootfs",
		"rm -rf --one-file-system /usr/local/lib/fastploy/bin",
		"rm -rf --one-file-system /run/fastploy/containerd",
		// A container's runc state left behind would refuse the next install's container of the same Replica.
		"rm -rf --one-file-system /run/fastploy/runc",
		// What the Agent kept for the Replicas, so the Server is bare again.
		"rm -rf --one-file-system /var/lib/fastploy/workloads",
		"rm -rf --one-file-system /var/lib/fastploy/artifacts",
		"rm -rf --one-file-system /var/lib/fastploy/logs",
		"rm -rf --one-file-system /var/lib/fastploy/net",
		"rmdir --ignore-fail-on-non-empty /usr/local/lib/fastploy",
	} {
		if !slices.Contains(h.ran, command) {
			t.Errorf("uninstall did not run %q: %v", command, h.ran)
		}
	}
	if _, ok := h.files[paths.Unit]; ok {
		t.Fatal("the unit is still there")
	}
}
