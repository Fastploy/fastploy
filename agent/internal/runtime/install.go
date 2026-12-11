package runtime

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

// Unit is Fastploy's containerd's systemd unit.
const Unit = "fastploy-containerd.service"

// Binaries are the runtime's programs from the Server bundle, by the names its release files carry: containerd, its
// shim and runc, and fastploy-init, which starts every container of a sealed bundle.
var Binaries = []string{"containerd", "containerd-shim-runc-v2", "runc", InitBinary}

// InitBinary is fastploy-init's name in the bundle and beside containerd.
const InitBinary = "fastploy-init"

// InstallPaths are where install step 8 puts Fastploy's containerd: its programs, its configuration and its unit. Its
// root and state hold images, snapshots and the shims' state; uninstall removes them.
type InstallPaths struct {
	// Agent is the Agent's binary, which the unit has check the firewall.
	Agent    string
	Binaries string
	Config   string
	Unit     string
	Root     string
	State    string
	Socket   string
	Cgroups  string
	// Runc is runc's state directory for Fastploy's containers.
	Runc string
	// Kept are the directories where the Agent keeps what it runs: the workloads document, the sealed bundles, the
	// Replicas' logs and the private network's state. Uninstall removes them.
	Kept []string
}

// SystemInstallPaths are the running Server's.
func SystemInstallPaths() InstallPaths {
	return InstallPaths{Agent: "/usr/local/bin/fastploy-agent", Binaries: "/usr/local/lib/fastploy/bin",
		Config: "/etc/fastploy/containerd/config.toml",
		Unit:   "/etc/systemd/system/" + Unit, Root: "/var/lib/fastploy/containerd", State: "/run/fastploy/containerd",
		Socket: "/run/fastploy/containerd.sock", Cgroups: CgroupRoot, Runc: "/run/fastploy/runc",
		Kept: []string{"/var/lib/fastploy/workloads", "/var/lib/fastploy/artifacts", "/var/lib/fastploy/logs",
			"/var/lib/fastploy/net", "/var/lib/fastploy/storage"}}
}

// config is containerd's configuration: its own root, state and socket, so a distribution's containerd or Docker on
// the same Server is never touched, and without the plugins Fastploy does not use (CRI and the like).
func (p InstallPaths) config() string {
	return `# Fastploy's containerd (ADR 0034), written by fastploy-agent install step 8.
version = 3
root = "` + p.Root + `"
state = "` + p.State + `"
disabled_plugins = [
  "io.containerd.grpc.v1.cri",
  "io.containerd.cri.v1.images",
  "io.containerd.cri.v1.runtime",
  "io.containerd.podsandbox.controller.v1.podsandbox",
  "io.containerd.nri.v1.nri",
]

[grpc]
  address = "` + p.Socket + `"

[ttrpc]
  address = "` + p.Socket + `.ttrpc"

[debug]
  address = ""

[metrics]
  address = ""
`
}

// unit runs containerd after the firewall, the mesh and the volume filesystem. It starts only while the firewall's
// rules are live (`firewall check`), and systemd tries again every 5 seconds until they are. It does not require the
// firewall's unit: systemd never starts a unit again whose requirement failed at boot, and stops it with the
// requirement. Only containerd itself is stopped with the unit (KillMode=process): the shims and their containers keep
// running through a restart or an upgrade of containerd, and through the Agent's.
func (p InstallPaths) unit() string {
	return `[Unit]
Description=Fastploy containerd
Documentation=https://fastploy.com
After=network-online.target fastploy-firewall.service fastploy-mesh.service fastploy-volumes.service
Wants=network-online.target fastploy-firewall.service

[Service]
Type=notify
Environment=PATH=` + p.Binaries + `:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ExecStartPre=` + p.Agent + ` firewall check
ExecStartPre=-/sbin/modprobe overlay
ExecStart=` + filepath.Join(p.Binaries, "containerd") + ` --config ` + p.Config + `
Delegate=yes
KillMode=process
Restart=always
RestartSec=5
LimitNPROC=infinity
LimitCORE=infinity
TasksMax=infinity
OOMScoreAdjust=-999

[Install]
WantedBy=multi-user.target
`
}

// Installed says whether step 8 is in place: the bundle's programs, the configuration and the unit as install writes
// them, and the unit active.
func Installed(ctx context.Context, host hostpolicy.Host, paths InstallPaths, source string) (bool, error) {
	for _, name := range Binaries {
		same, err := sameFile(host, filepath.Join(source, name), filepath.Join(paths.Binaries, name))
		if err != nil || !same {
			return false, err
		}
	}
	for path, content := range map[string]string{paths.Config: paths.config(), paths.Unit: paths.unit()} {
		written, err := host.ReadFile(path)
		if errors.Is(err, fs.ErrNotExist) || (err == nil && string(written) != content) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
	}
	active, err := host.Run(ctx, "systemctl", "is-active", Unit)
	return err == nil && strings.TrimSpace(string(active)) == "active", nil
}

func sameFile(host hostpolicy.Host, source, installed string) (bool, error) {
	want, err := host.ReadFile(source)
	if err != nil {
		return false, fmt.Errorf("the Server bundle's %s: %w", filepath.Base(source), err)
	}
	have, err := host.ReadFile(installed)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return sha256.Sum256(want) == sha256.Sum256(have), nil
}

// Install puts the bundle's programs in source in place with containerd's configuration and unit, and starts it. A
// changed program restarts containerd, which keeps the running containers (KillMode=process). Running it again
// changes nothing.
func Install(ctx context.Context, host hostpolicy.Host, paths InstallPaths, source string) error {
	changed := false
	for _, name := range Binaries {
		same, err := sameFile(host, filepath.Join(source, name), filepath.Join(paths.Binaries, name))
		if err != nil {
			return err
		}
		if !same {
			data, err := host.ReadFile(filepath.Join(source, name))
			if err != nil {
				return err
			}
			if err := host.WriteFile(filepath.Join(paths.Binaries, name), data, 0o755); err != nil {
				return err
			}
			changed = true
		}
	}
	for path, content := range map[string]string{paths.Config: paths.config(), paths.Unit: paths.unit()} {
		written, err := host.ReadFile(path)
		if err == nil && bytes.Equal(written, []byte(content)) {
			continue
		}
		if err := host.WriteFile(path, []byte(content), 0o644); err != nil {
			return err
		}
		changed = true
	}
	if _, err := host.Run(ctx, "systemctl", "daemon-reload"); err != nil {
		return err
	}
	if _, err := host.Run(ctx, "systemctl", "enable", "--now", Unit); err != nil {
		return err
	}
	if changed {
		if _, err := host.Run(ctx, "systemctl", "restart", Unit); err != nil {
			return err
		}
	}
	return nil
}

// Upgrade puts the programs in source in place where install step 8 installed Fastploy's containerd, restarting it,
// which keeps every container (KillMode=process), and says whether it changed anything. Before step 8, and when they
// are in place already, it does nothing: a new Server bundle reaches a running Server through it.
func Upgrade(ctx context.Context, host hostpolicy.Host, paths InstallPaths, source string) (bool, error) {
	if _, err := host.Stat(paths.Unit); errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	installed, err := Installed(ctx, host, paths, source)
	if err != nil || installed {
		return false, err
	}
	return true, Install(ctx, host, paths, source)
}

// Uninstall stops every container Fastploy runs and containerd, unmounts their file systems, and removes the programs,
// the configuration, the unit, the images and the state.
func Uninstall(ctx context.Context, host hostpolicy.Host, paths InstallPaths) error {
	var failures []error
	// cgroup.kill ends every process of every container at once, wherever its shim is. It is a kernel file, written in
	// place.
	if err := os.WriteFile(filepath.Join(paths.Cgroups, "cgroup.kill"), []byte("1"), 0o644); err != nil &&
		!errors.Is(err, fs.ErrNotExist) {
		failures = append(failures, err)
	}
	_, _ = host.Run(ctx, "systemctl", "kill", "--kill-whom=all", "--signal=SIGKILL", Unit)
	_, _ = host.Run(ctx, "systemctl", "disable", "--now", Unit)
	mounts, err := host.ReadFile("/proc/self/mounts")
	if err == nil {
		for _, target := range MountsUnder(string(mounts), paths.State, paths.Root) {
			if _, err := host.Run(ctx, "umount", "-l", target); err != nil {
				failures = append(failures, err)
			}
		}
	}
	// The containers' cgroups go once their processes are gone, the deepest first.
	_, _ = host.Run(ctx, "find", paths.Cgroups, "-depth", "-type", "d", "-exec", "rmdir", "{}", ";")
	for _, path := range []string{paths.Unit, paths.Config} {
		if err := host.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			failures = append(failures, err)
		}
	}
	directories := append([]string{paths.Binaries, paths.Root, paths.State, paths.Runc, filepath.Dir(paths.Config)},
		paths.Kept...)
	for _, directory := range directories {
		if _, err := host.Run(ctx, "rm", "-rf", "--one-file-system", directory); err != nil {
			failures = append(failures, err)
		}
	}
	_, _ = host.Run(ctx, "rmdir", "--ignore-fail-on-non-empty", filepath.Dir(paths.Binaries))
	_, err = host.Run(ctx, "systemctl", "daemon-reload")
	return errors.Join(append(failures, err)...)
}

// MountsUnder are the mount points of /proc/self/mounts below any of the directories, deepest first.
func MountsUnder(mounts string, directories ...string) []string {
	var targets []string
	for line := range strings.SplitSeq(mounts, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		target := strings.ReplaceAll(fields[1], `\040`, " ")
		for _, directory := range directories {
			if strings.HasPrefix(target, directory+string(os.PathSeparator)) {
				targets = append(targets, target)
				break
			}
		}
	}
	for i, j := 0, len(targets)-1; i < j; i, j = i+1, j-1 {
		targets[i], targets[j] = targets[j], targets[i]
	}
	return targets
}
