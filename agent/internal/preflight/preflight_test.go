package preflight

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// fakeHost is a Server that passes every check until a test changes it.
type fakeHost struct {
	facts       v1.Facts
	files       map[string]string
	exists      map[string]bool
	commands    map[string]string
	failing     map[string]bool
	filesystems map[string]Filesystem
	root        Latency
	volume      Latency
	rootErr     error
	volumeErr   error
	ran         []string
	onVolume    func()
	links       map[string]string
	// routes are `ip -json -4 route show table all`'s objects.
	routes []string
}

const ipRoutes = "ip -json -4 route show table all"

func newFakeHost() *fakeHost {
	return &fakeHost{
		facts: v1.Facts{
			OS:          v1.OSFacts{ID: "ubuntu", Version: "26.04"},
			Arch:        "amd64",
			CPUs:        4,
			MemoryBytes: 8 << 30,
			Clock:       v1.ClockFacts{Synchronized: true},
		},
		files: map[string]string{
			"/proc/net/tcp":                    "  sl  local_address rem_address   st\n   0: 0100007F:0035 00000000:0000 0A\n   1: 00000000:0016 00000000:0000 0A\n",
			"/proc/net/udp":                    "  sl  local_address rem_address   st\n   0: 00000000:0044 00000000:0000 07\n",
			cgroupRoot + "/cgroup.controllers": "cpuset cpu io memory hugetlb pids rdma misc\n",
		},
		exists: map[string]bool{
			"/sys/module/wireguard": true, "/sys/module/nf_tables": true, "/sys/module/overlay": true,
			"/sys/module/veth": true, "/sys/module/loop": true, "/sys/module/xfs": true,
		},
		commands: map[string]string{
			"ufw status": "Status: inactive\n",
			"findmnt --noheadings --output MAJ:MIN /": "8:1  \n",
		},
		// The default route through eth0, its subnet 192.168.1.0/24, and the Server's address on it.
		routes: []string{
			`{"dst":"default","gateway":"192.168.1.1","dev":"eth0","protocol":"dhcp","metric":100,"flags":[]}`,
			`{"dst":"192.168.1.0/24","dev":"eth0","protocol":"kernel","scope":"link","prefsrc":"192.168.1.5","flags":[]}`,
			`{"type":"local","dst":"192.168.1.5","table":"local","dev":"eth0","scope":"host","flags":[]}`,
			`{"type":"broadcast","dst":"192.168.1.255","table":"local","dev":"eth0","scope":"link","flags":[]}`,
			`{"type":"local","dst":"127.0.0.0/8","table":"local","dev":"lo","scope":"host","flags":[]}`,
		},
		links:   map[string]string{},
		failing: map[string]bool{},
		filesystems: map[string]Filesystem{
			"/var/lib": {Type: "ext4", SizeBytes: 80e9, FreeBytes: 72e9},
			cgroupRoot: {Type: "cgroup2"},
		},
		root:   Latency{P50: time.Millisecond, P99: 2140 * time.Microsecond},
		volume: Latency{P50: 2 * time.Millisecond, P99: 3412 * time.Microsecond},
	}
}

func (h *fakeHost) Facts(context.Context) (v1.Facts, error) { return h.facts, nil }

func (h *fakeHost) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	line := strings.Join(append([]string{name}, args...), " ")
	h.ran = append(h.ran, line)
	if h.failing[line] {
		return nil, errors.New(line + " failed")
	}
	output, ok := h.commands[line]
	if !ok && line == ipRoutes {
		return []byte("[" + strings.Join(h.routes, ",") + "]"), nil
	}
	if !ok && name == "lsblk" {
		// The system disk with the root filesystem, and a second disk nothing is mounted from.
		return []byte(`{"blockdevices":[{"name":"/dev/sda","maj:min":"8:0","mountpoints":[null],"children":[` +
			`{"name":"/dev/sda1","maj:min":"8:1","mountpoints":["/"]}]},` +
			`{"name":"/dev/sdb","maj:min":"8:16","mountpoints":[null]}]}`), nil
	}
	if !ok {
		return nil, errors.New(name + ": not found")
	}
	return []byte(output), nil
}

func (h *fakeHost) Exists(path string) bool { return h.exists[path] }

// DeviceNumber numbers each device as linked, 8:16 by default; lsblk's default tree knows it as /dev/sdb.
func (h *fakeHost) DeviceNumber(path string) (string, error) {
	if number, ok := h.links[path]; ok {
		return number, nil
	}
	return "8:16", nil
}

func (h *fakeHost) ReadFile(path string) ([]byte, error) {
	content, ok := h.files[path]
	if !ok {
		return nil, errors.New(path + ": no such file")
	}
	return []byte(content), nil
}

func (h *fakeHost) Filesystem(path string) (Filesystem, error) {
	filesystem, ok := h.filesystems[path]
	if !ok {
		return Filesystem{}, errors.New(path + ": no such directory")
	}
	return filesystem, nil
}

func (h *fakeHost) FsyncRoot(context.Context, string) (Latency, error) { return h.root, h.rootErr }
func (h *fakeHost) FsyncVolume(context.Context, string) (Latency, error) {
	return h.volume, h.volumeErr
}

func named(report Report, name string) Check {
	for _, check := range report.Checks {
		if check.Name == name {
			return check
		}
	}
	return Check{}
}

func run(t *testing.T, host Host, options Options) Report {
	t.Helper()
	report, err := Run(context.Background(), host, options)
	if err != nil {
		t.Fatal(err)
	}
	return report
}

func TestAServerThatMeetsEveryRulePassesAndRecordsFsync(t *testing.T) {
	report := run(t, newFakeHost(), Options{})
	if !report.Passed || len(report.Refusals()) != 0 {
		t.Fatalf("refused: %v", report.Refusals())
	}
	names := []string{}
	for _, check := range report.Checks {
		names = append(names, check.Name)
	}
	want := []string{CheckOS, CheckArchitecture, CheckResources, CheckUfw, CheckCgroups, CheckKernelModules,
		CheckRuntimes, CheckClock, CheckAddresses, CheckPorts, CheckLoopFile, CheckFsync}
	if !slices.Equal(names, want) {
		t.Fatalf("checks %v, want %v", names, want)
	}
	volume := int64(3412)
	if report.Fsync == nil || report.Fsync.RootP99Micros != 2140 || *report.Fsync.VolumeP99Micros != volume {
		t.Fatalf("fsync %+v", report.Fsync)
	}
	if got := report.Summary(); got != "Every check passed. fsync p99: 2.1 ms on the root filesystem, 3.4 ms inside a volume." {
		t.Fatalf("summary %q", got)
	}
}

// Each refusal names its rule and the value found.
func TestEachRefusalNamesItsRuleAndItsValue(t *testing.T) {
	cases := map[string]struct {
		change  func(*fakeHost)
		options Options
		want    string
	}{
		"an older Ubuntu": {
			change: func(h *fakeHost) { h.facts.OS.Version = "22.04" },
			want:   "OS: ubuntu 22.04, only Ubuntu 24.04 and 26.04 are supported.",
		},
		"another distribution": {
			change: func(h *fakeHost) { h.facts.OS = v1.OSFacts{ID: "debian", Version: "13"} },
			want:   "OS: debian 13, only Ubuntu 24.04 and 26.04 are supported.",
		},
		"Architecture": {
			change: func(h *fakeHost) { h.facts.Arch = "riscv64" },
			want:   "Architecture: riscv64, only amd64 and arm64 are supported.",
		},
		"one CPU": {
			change: func(h *fakeHost) { h.facts.CPUs = 1 },
			want:   "Resources: 1 CPU, at least 2 CPUs are needed.",
		},
		"memory just under the line": {
			change: func(h *fakeHost) { h.facts.MemoryBytes = 3_799_999 * 1024 },
			want:   "Resources: 3,799,999 KiB of memory, at least 3,800,000 KiB of memory are needed.",
		},
		"free space": {
			// With a named device, so loop mode's own refusal of so little space does not show too.
			change: func(h *fakeHost) {
				h.filesystems["/var/lib"] = Filesystem{Type: "ext4", SizeBytes: 40e9, FreeBytes: 25e9}
				h.exists["/dev/disk/by-id/nvme-data"] = true
				h.commands["blockdev --getsize64 /dev/disk/by-id/nvme-data"] = "214748364800\n"
				h.commands["wipefs --no-act --json --output TYPE,LABEL /dev/disk/by-id/nvme-data"] = ""
			},
			options: Options{VolumeDevice: "/dev/disk/by-id/nvme-data"},
			want:    "Resources: 24,414,062 KiB free on /var/lib, at least 30,000,000 KiB free are needed.",
		},
		"ufw": {
			change: func(h *fakeHost) { h.commands["ufw status"] = "Status: active\n\nTo Action From\n" },
			want:   "ufw: active, Fastploy's firewall replaces it: turn it off with `ufw disable`.",
		},
		"cgroup v1": {
			change: func(h *fakeHost) { h.filesystems[cgroupRoot] = Filesystem{Type: "tmpfs"} },
			want: "cgroups: /sys/fs/cgroup is tmpfs, not cgroup v2, Fastploy's containers need the unified cgroup v2 " +
				"hierarchy: remove systemd.unified_cgroup_hierarchy=0 from the kernel's command line and reboot.",
		},
		"a missing cgroup controller": {
			change: func(h *fakeHost) { h.files[cgroupRoot+"/cgroup.controllers"] = "cpuset cpu memory\n" },
			want: "cgroups: unified, without io, pids, Fastploy limits and measures containers with the cpu, io, " +
				"memory, pids controllers.",
		},
		"a module that cannot load": {
			change: func(h *fakeHost) { delete(h.exists, "/sys/module/overlay"); h.failing["modprobe overlay"] = true },
			want: "Kernel modules: overlay cannot be loaded, the mesh, the firewall, containers and the volume " +
				"filesystem need wireguard, nf_tables, overlay, veth, loop, xfs.",
		},
		"Docker inside Fastploy's directories": {
			change: func(h *fakeHost) {
				h.exists[dockerConfig] = true
				h.files[dockerConfig] = `{"data-root": "/var/lib/fastploy/docker", "hosts": ["unix:///run/fastploy/docker.sock", "tcp://127.0.0.1:2375"]}`
			},
			want: "Container runtimes: Docker's data-root /var/lib/fastploy/docker, Docker's hosts " +
				"/run/fastploy/docker.sock, Fastploy's containerd keeps /var/lib/fastploy, /run/fastploy, /etc/fastploy " +
				"to itself: point the other runtime elsewhere.",
		},
		"containerd holding Fastploy's state": {
			change: func(h *fakeHost) {
				h.exists[containerdConfig] = true
				h.files[containerdConfig] = "version = 3\nroot = \"/var/lib/containerd\"\nstate = \"/run\"\n"
			},
			want: "Container runtimes: containerd's state /run, Fastploy's containerd keeps /var/lib/fastploy, " +
				"/run/fastploy, /etc/fastploy to itself: point the other runtime elsewhere.",
		},
		"containerd's socket through /var/run, after a comment": {
			change: func(h *fakeHost) {
				h.exists[containerdConfig] = true
				h.files[containerdConfig] = "version = 2\n[grpc] # the API\n  address = \"/var/run/fastploy/containerd.sock\" # moved\n"
			},
			want: "Container runtimes: containerd's grpc.address /var/run/fastploy/containerd.sock, Fastploy's " +
				"containerd keeps /var/lib/fastploy, /run/fastploy, /etc/fastploy to itself: point the other runtime elsewhere.",
		},
		"snap Docker's data-root inside Fastploy's": {
			change: func(h *fakeHost) {
				h.exists[snapDockerConfig] = true
				h.files[snapDockerConfig] = `{"data-root": "/var/lib/fastploy/docker"}`
			},
			want: "Container runtimes: snap Docker's data-root /var/lib/fastploy/docker, Fastploy's containerd keeps " +
				"/var/lib/fastploy, /run/fastploy, /etc/fastploy to itself: point the other runtime elsewhere.",
		},
		"dockerd's flags from a drop-in": {
			change: func(h *fakeHost) {
				h.exists["/usr/bin/dockerd"] = true
				h.commands["systemctl cat docker.service"] = "[Service]\nExecStart=/usr/bin/dockerd -H fd://\n" +
					"# /etc/systemd/system/docker.service.d/override.conf\n[Service]\nExecStart=\n" +
					"ExecStart=/usr/bin/dockerd -H unix:///run/fastploy/docker.sock \\\n  --data-root=/var/lib/fastploy/docker\n"
			},
			want: "Container runtimes: Docker's data-root /var/lib/fastploy/docker, Docker's hosts " +
				"/run/fastploy/docker.sock, Fastploy's containerd keeps /var/lib/fastploy, /run/fastploy, /etc/fastploy to " +
				"itself: point the other runtime elsewhere.",
		},
		"dockerd's --bip from a drop-in": {
			change: func(h *fakeHost) {
				h.exists["/usr/bin/dockerd"] = true
				h.commands["systemctl cat docker.service"] = "ExecStart=/usr/bin/dockerd --bip 10.42.7.1/24 --default-address-pool base=172.30.0.0/16,size=24\n"
			},
			want: "Addresses: Docker's bip 10.42.7.1/24, Fastploy's containers use 10.42.0.0/16: move those networks out " +
				"of it.",
		},
		"a network inside the container range": {
			change: func(h *fakeHost) {
				// 10.42.3.0/24 on a cloud's private interface.
				h.routes = append(h.routes, `{"dst":"10.42.3.0/24","dev":"ens10","scope":"link","flags":[]}`)
			},
			want: "Addresses: route 10.42.3.0/24 on ens10, Fastploy's containers use 10.42.0.0/16: move those " +
				"networks out of it.",
		},
		"a wider LAN whose gateway is inside the container range": {
			change: func(h *fakeHost) {
				// 10.0.0.0/8 through 10.42.0.1.
				h.routes = append(h.routes, `{"dst":"10.0.0.0/8","gateway":"10.42.0.1","dev":"ens10","flags":[]}`)
			},
			want: "Addresses: gateway 10.42.0.1 on ens10, Fastploy's containers use 10.42.0.0/16: move those networks " +
				"out of it.",
		},
		"an interface address inside the container range": {
			change: func(h *fakeHost) {
				// A VPN's 10.42.0.5/8, on an interface the facts' LAN leaves out.
				h.routes = append(h.routes, `{"dst":"10.0.0.0/8","dev":"wg1","scope":"link","flags":[]}`,
					`{"type":"local","dst":"10.42.0.5","table":"local","dev":"wg1","scope":"host","flags":[]}`,
					`{"type":"broadcast","dst":"10.255.255.255","table":"local","dev":"wg1","scope":"link","flags":[]}`)
			},
			want: "Addresses: address 10.42.0.5 on wg1 in table local, Fastploy's containers use 10.42.0.0/16: move " +
				"those networks out of it.",
		},
		"a route in another routing table": {
			change: func(h *fakeHost) {
				// A VPN's subnet route, which policy routing consults before the main table, and its multipath gateway.
				h.routes = append(h.routes, `{"dst":"10.42.0.0/20","dev":"tailscale0","table":"52","flags":[]}`,
					`{"dst":"10.0.0.0/8","table":"7","nexthops":[{"gateway":"192.168.1.2","dev":"eth0"},`+
						`{"gateway":"10.42.9.1","dev":"eth1"}],"flags":[]}`)
			},
			want: "Addresses: route 10.42.0.0/20 on tailscale0 in table 52, gateway 10.42.9.1 on eth1 in table 7, " +
				"Fastploy's containers use 10.42.0.0/16: move those networks out of it.",
		},
		"routes that cannot be read": {
			change: func(h *fakeHost) { h.failing[ipRoutes] = true },
			want:   "Addresses: unknown, the routes could not be read: ip -json -4 route show table all failed.",
		},
		"Docker's address pools over the container range": {
			change: func(h *fakeHost) {
				h.exists[dockerConfig] = true
				h.files[dockerConfig] = `{"bip": "172.26.0.1/16", "default-address-pools": [{"base": "10.0.0.0/8", "size": 24}]}`
			},
			want: "Addresses: Docker's default-address-pools 10.0.0.0/8, Fastploy's containers use 10.42.0.0/16: move " +
				"those networks out of it.",
		},
		"clock": {
			change: func(h *fakeHost) { h.facts.Clock.Synchronized = false },
			want: "Clock: not synchronized, the Server bundle's expiry and signed requests need a synchronized clock: " +
				"`timedatectl set-ntp true`.",
		},
		"ports": {
			change: func(h *fakeHost) {
				// 0050 is 80 listening on IPv6; 01BB is 443 established, not listening; CA6C is 51820 bound for UDP.
				h.files["/proc/net/tcp6"] = "  sl  local_address\n   0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A\n" +
					"   1: 00000000000000000000000000000000:01BB 0A0B0C0D000000000000000000000000:D431 01\n"
				h.files["/proc/net/udp"] += "   1: 00000000:CA6C 00000000:0000 07\n"
			},
			want: "Ports: 80/tcp, 51820/udp already bound, Fastploy needs TCP 80, 443, 5432, 6379, 6543 and 27017 and UDP " +
				"443 and 51820 free, and 53 not bound on every address.",
		},
		"port 53 on every address": {
			// 0035 is 53: on 127.0.0.53, as systemd-resolved binds it, it passes; on every address it does not.
			change: func(h *fakeHost) {
				h.files["/proc/net/udp"] += "   1: 3500007F:0035 00000000:0000 07\n   2: 00000000:0035 00000000:0000 07\n"
			},
			want: "Ports: 53/udp already bound, Fastploy needs TCP 80, 443, 5432, 6379, 6543 and 27017 and UDP 443 and " +
				"51820 free, and 53 not bound on every address.",
		},
		"volume device not by id": {
			options: Options{VolumeDevice: "/dev/sdb"},
			want:    "Volume device: /dev/sdb, name it by its /dev/disk/by-id/ path, which never changes.",
		},
		// A path that starts in /dev/disk/by-id/ but leaves it names whatever it reaches.
		"volume device that leaves /dev/disk/by-id": {
			change:  func(h *fakeHost) { h.exists["/dev/disk/by-id/../../sdb"] = true },
			options: Options{VolumeDevice: "/dev/disk/by-id/../../sdb"},
			want:    "Volume device: /dev/disk/by-id/../../sdb, name it by its /dev/disk/by-id/ path, which never changes.",
		},
		"a small volume device": {
			change: func(h *fakeHost) {
				h.exists["/dev/disk/by-id/ata-small"] = true
				h.commands["blockdev --getsize64 /dev/disk/by-id/ata-small"] = "10737418240\n"
			},
			options: Options{VolumeDevice: "/dev/disk/by-id/ata-small"},
			want:    "Volume device: /dev/disk/by-id/ata-small is 10.0 GiB, at least 20 GiB is needed.",
		},
		"a volume device whose partition is mounted": {
			change: func(h *fakeHost) {
				h.exists["/dev/disk/by-id/ata-data"] = true
				h.commands["blockdev --getsize64 /dev/disk/by-id/ata-data"] = "107374182400\n"
				h.commands["lsblk --json --paths --output NAME,MAJ:MIN,MOUNTPOINTS"] = `{"blockdevices":[` +
					`{"name":"/dev/sdb","maj:min":"8:16","mountpoints":[null],"children":[` +
					`{"name":"/dev/sdb1","maj:min":"8:17","mountpoints":["/srv/data"]}]}]}`
			},
			options: Options{VolumeDevice: "/dev/disk/by-id/ata-data", WipeVolumeDevice: true},
			want: "Volume device: /dev/disk/by-id/ata-data (/dev/sdb), /dev/sdb1 is mounted on /srv/data, " +
				"a device in use is never erased: unmount it, or name another.",
		},
		"the system disk": {
			change: func(h *fakeHost) {
				h.exists["/dev/disk/by-id/ata-root"] = true
				h.links["/dev/disk/by-id/ata-root"] = "8:0"
				h.commands["blockdev --getsize64 /dev/disk/by-id/ata-root"] = "107374182400\n"
			},
			options: Options{VolumeDevice: "/dev/disk/by-id/ata-root", WipeVolumeDevice: true},
			want: "Volume device: /dev/disk/by-id/ata-root (/dev/sda), it holds the root filesystem, " +
				"the system disk is never used for volumes: name another device.",
		},
		"a volume device that holds a filesystem": {
			change: func(h *fakeHost) {
				h.exists["/dev/disk/by-id/ata-used"] = true
				h.commands["blockdev --getsize64 /dev/disk/by-id/ata-used"] = "107374182400\n"
				h.commands["wipefs --no-act --json --output TYPE,LABEL /dev/disk/by-id/ata-used"] = `{"signatures":[` +
					`{"type":"gpt","label":null},{"type":"ext4","label":"data"}]}`
			},
			options: Options{VolumeDevice: "/dev/disk/by-id/ata-used"},
			want: "Volume device: /dev/disk/by-id/ata-used, 100.0 GiB, holds gpt, ext4, erase it with " +
				"--wipe-volume-device, or name an empty device.",
		},
		"a device lsblk does not list, mounted in this namespace": {
			// A device passed into a container: lsblk lists no device-mapper devices there.
			change: func(h *fakeHost) {
				h.exists["/dev/disk/by-id/fastploy-drill-dev"] = true
				h.links["/dev/disk/by-id/fastploy-drill-dev"] = "252:7"
				h.commands["blockdev --getsize64 /dev/disk/by-id/fastploy-drill-dev"] = "32212254720\n"
				h.files["/proc/self/mountinfo"] = "1234 25 252:7 / /mnt/d rw,relatime shared:1 - xfs /dev/dm-7 rw\n"
			},
			options: Options{VolumeDevice: "/dev/disk/by-id/fastploy-drill-dev", WipeVolumeDevice: true},
			want: "Volume device: /dev/disk/by-id/fastploy-drill-dev (/dev/disk/by-id/fastploy-drill-dev), " +
				"/dev/disk/by-id/fastploy-drill-dev is mounted on /mnt/d, a device in use is never erased: unmount it, or name another.",
		},
		"a device lsblk does not list, holding the root": {
			change: func(h *fakeHost) {
				h.exists["/dev/disk/by-id/fastploy-drill-dev"] = true
				h.links["/dev/disk/by-id/fastploy-drill-dev"] = "252:4"
				h.commands["blockdev --getsize64 /dev/disk/by-id/fastploy-drill-dev"] = "32212254720\n"
				h.commands["findmnt --noheadings --output MAJ:MIN /"] = "252:4\n"
			},
			options: Options{VolumeDevice: "/dev/disk/by-id/fastploy-drill-dev", WipeVolumeDevice: true},
			want: "Volume device: /dev/disk/by-id/fastploy-drill-dev (/dev/disk/by-id/fastploy-drill-dev), it holds the " +
				"root filesystem, the system disk is never used for volumes: name another device.",
		},
		"loop mode on btrfs": {
			change: func(h *fakeHost) {
				h.filesystems["/var/lib"] = Filesystem{Type: "btrfs", SizeBytes: 500e9, FreeBytes: 450e9}
			},
			want: "Loop file: the root filesystem is btrfs, loop mode needs ext4 or XFS: name a device for volumes " +
				"with --volume-device.",
		},
		"loop mode on a 40 GB root": {
			// About 8 GB used by a fresh Ubuntu 26.04 and 32 GB free: past the 30 GB free, short of the loop file.
			change: func(h *fakeHost) {
				h.filesystems["/var/lib"] = Filesystem{Type: "ext4", SizeBytes: 40e9, FreeBytes: 32e9}
			},
			want: "Loop file: root 37.3 GiB, 29.8 GiB free, reserve 20.0 GiB, loop file 9.0 GiB, 11.0 GiB short of the " +
				"20 GiB loop mode needs: free space on the root or name a device for volumes with --volume-device.",
		},
	}
	for name, test := range cases {
		t.Run(name, func(t *testing.T) {
			host := newFakeHost()
			if test.change != nil {
				test.change(host)
			}
			report := run(t, host, test.options)
			if report.Passed || !slices.Equal(report.Refusals(), []string{test.want}) {
				t.Fatalf("refusals %q,\nwant %q", report.Refusals(), test.want)
			}
		})
	}
}

func TestEveryRefusalShowsAtOnce(t *testing.T) {
	host := newFakeHost()
	host.facts.CPUs = 1
	host.facts.Clock.Synchronized = false
	host.commands["ufw status"] = "Status: active\n"
	report := run(t, host, Options{})
	if len(report.Refusals()) != 3 || !strings.Contains(report.Summary(), "Clock: not synchronized") {
		t.Fatalf("summary %q", report.Summary())
	}
}

func TestAnEmptyOrWipedVolumeDevicePassesAndSkipsLoopMode(t *testing.T) {
	host := newFakeHost()
	device := "/dev/disk/by-id/nvme-data"
	host.exists[device] = true
	host.commands["blockdev --getsize64 "+device] = "214748364800\n"
	host.commands["wipefs --no-act --json --output TYPE,LABEL "+device] = ""
	report := run(t, host, Options{VolumeDevice: device})
	if !report.Passed || report.Loop != nil || named(report, CheckVolumeDevice).Value != device+", 200.0 GiB, empty" {
		t.Fatalf("report %+v", report)
	}
	host.commands["wipefs --no-act --json --output TYPE,LABEL "+device] = `{"signatures":[{"type":"xfs","label":null}]}`
	report = run(t, host, Options{VolumeDevice: device, WipeVolumeDevice: true})
	if check := named(report, CheckVolumeDevice); !report.Passed || check.Value != device+", 200.0 GiB, holds xfs, to be erased" {
		t.Fatalf("report %+v", check)
	}
}

// Uninstall without --erase-data keeps the volume filesystem with its data, and installing again keeps it: its space
// on the root or its device's filesystem must not refuse that install.
func TestTheVolumeFilesystemOfAnEarlierInstallIsKept(t *testing.T) {
	host := newFakeHost()
	// The loop file holds the root's space: what is left is the reserve, under the 30 GB a new install needs.
	host.filesystems["/var/lib"] = Filesystem{Type: "ext4", SizeBytes: 80e9, FreeBytes: 22e9}
	host.exists["/var/lib/fastploy/volumes.img"] = true
	report := run(t, host, Options{})
	if !report.Passed || report.Loop != nil || named(report, CheckLoopFile).Value != "the root filesystem is ext4, "+
		"/var/lib/fastploy/volumes.img of an earlier install is kept with its volumes" {
		t.Fatalf("report %+v", report.Checks)
	}
	device := "/dev/disk/by-id/nvme-data"
	host = newFakeHost()
	host.exists[device] = true
	host.commands["blockdev --getsize64 "+device] = "214748364800\n"
	host.commands["wipefs --no-act --json --output TYPE,LABEL "+device] = `{"signatures":[{"type":"xfs","label":"fastploy-vol"}]}`
	report = run(t, host, Options{VolumeDevice: device})
	if !report.Passed || named(report, CheckVolumeDevice).Value != device+", 200.0 GiB, holds the volume filesystem of an earlier "+
		"install, which is kept" {
		t.Fatalf("report %+v", named(report, CheckVolumeDevice))
	}
	// Another XFS filesystem is not Fastploy's: it is erased only when the person says so.
	host.commands["wipefs --no-act --json --output TYPE,LABEL "+device] = `{"signatures":[{"type":"xfs","label":"backups"}]}`
	if report := run(t, host, Options{VolumeDevice: device}); report.Passed {
		t.Fatalf("passed %+v", named(report, CheckVolumeDevice))
	}
}

// Repair runs on an installed Server: its own container routes and ports are expected, and the volume filesystem
// exists.
func TestRepairSkipsAddressesPortsAndTheVolumeFilesystem(t *testing.T) {
	host := newFakeHost()
	host.routes = append(host.routes, `{"dst":"10.42.0.10","dev":"fpc1","scope":"link","flags":[]}`)
	host.files["/proc/net/tcp"] += "   2: 00000000:01BB 00000000:0000 0A\n"
	host.filesystems["/var/lib"] = Filesystem{Type: "ext4", SizeBytes: 80e9, FreeBytes: 31e9}
	host.files["/etc/fastploy/volumes.json"] = `{"builds":false,"phase":"made"}`
	report := run(t, host, Options{Installed: true})
	if !report.Passed {
		t.Fatalf("repair refused: %v", report.Refusals())
	}
	for _, check := range report.Checks {
		if check.Name == CheckAddresses || check.Name == CheckPorts || check.Name == CheckLoopFile {
			t.Fatalf("repair ran %s", check.Name)
		}
	}
	if report := run(t, host, Options{}); report.Passed {
		t.Fatal("install passed with a container route and 443 taken")
	}
}

func TestAModuleLoadedNowOrBuiltInPasses(t *testing.T) {
	host := newFakeHost()
	delete(host.exists, "/sys/module/veth")
	host.commands["modprobe veth"] = ""
	if report := run(t, host, Options{}); !report.Passed {
		t.Fatalf("refused: %v", report.Refusals())
	}
	if !slices.Contains(host.ran, "modprobe veth") || slices.Contains(host.ran, "modprobe loop") {
		t.Fatalf("ran %v", host.ran)
	}
}

// Docker and a distribution's containerd may stay: with their own directories, sockets and
// address ranges, the Server passes, and the report names what it found.
func TestAServerRunningDockerAndContainerdPasses(t *testing.T) {
	host := newFakeHost()
	host.exists["/usr/bin/dockerd"] = true
	host.exists[containerdConfig] = true
	host.files[containerdConfig] = "version = 2\n[grpc]\n  address = \"/run/containerd/containerd.sock\"\n" +
		"[plugins.\"io.containerd.grpc.v1.cri\"]\n  root = \"/var/lib/fastploy-not-this\"\n"
	// docker0's 172.17.0.0/16, and a wider route that holds the container range, which Fastploy's routes outrank.
	host.routes = append(host.routes, `{"dst":"172.17.0.0/16","dev":"docker0","scope":"link","flags":[]}`,
		`{"dst":"10.0.0.0/8","gateway":"10.0.0.1","dev":"ens10","flags":[]}`,
		`{"type":"local","dst":"172.17.0.1","table":"local","dev":"docker0","scope":"host","flags":[]}`)
	report := run(t, host, Options{})
	if !report.Passed {
		t.Fatalf("refused: %v", report.Refusals())
	}
	if got := named(report, CheckRuntimes).Value; got != "Docker (/var/lib/docker, /run/docker), "+
		"containerd (/var/lib/containerd, /run/containerd, /run/containerd/containerd.sock)" {
		t.Fatalf("runtimes %q", got)
	}
	if got := named(report, CheckAddresses).Value; got != "10.42.0.0/16 is free" {
		t.Fatalf("addresses %q", got)
	}
}

func TestAServerWithoutUfwPasses(t *testing.T) {
	host := newFakeHost()
	delete(host.commands, "ufw status")
	if report := run(t, host, Options{}); !report.Passed {
		t.Fatalf("refused: %v", report.Refusals())
	}
}

// fsync is recorded, never refused: the control plane applies the Control rule to the number.
func TestFsyncNeverRefusesAndSaysWhatItCouldNotMeasure(t *testing.T) {
	host := newFakeHost()
	host.root = Latency{P99: 80 * time.Millisecond}
	host.volumeErr = errors.New("mkfs.xfs is not installed")
	report := run(t, host, Options{})
	if !report.Passed || report.Fsync.RootP99Micros != 80000 || report.Fsync.VolumeP99Micros != nil {
		t.Fatalf("report %+v", report.Fsync)
	}
	if got := report.Checks[len(report.Checks)-1].Value; got != "80.0 ms on the root filesystem, not measured inside a volume: mkfs.xfs is not installed" {
		t.Fatalf("value %q", got)
	}
	host.rootErr = errors.New("read-only file system")
	report = run(t, host, Options{})
	if !report.Passed || report.Fsync != nil {
		t.Fatalf("report %+v", report)
	}
}

func TestTheReportIsJSON(t *testing.T) {
	data, err := json.Marshal(run(t, newFakeHost(), Options{Builds: true}))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"passed":true`, `"name":"Loop file"`, `"reserveBytes":42949672960`, `"rootP99Micros":2140`} {
		if !strings.Contains(string(data), want) {
			t.Fatalf("%s lacks %s", data, want)
		}
	}
}

func TestLatencyIsByNearestRank(t *testing.T) {
	durations := make([]time.Duration, 0, 1000)
	for i := 1000; i >= 1; i-- {
		durations = append(durations, time.Duration(i)*time.Microsecond)
	}
	if latency := latencyOf(durations); latency.P50 != 500*time.Microsecond || latency.P99 != 990*time.Microsecond {
		t.Fatalf("latency %+v", latency)
	}
	if latency := latencyOf(nil); latency.P99 != 0 {
		t.Fatalf("latency %+v", latency)
	}
}

func TestThousands(t *testing.T) {
	for value, want := range map[int64]string{0: "0", 999: "999", 1000: "1,000", 3800000: "3,800,000", -1234: "-1,234"} {
		if got := thousands(value); got != want {
			t.Fatalf("thousands(%d) = %q", value, got)
		}
	}
}

// On an installed Server the loop file holds the root's space by design: repair must not refuse for want of the
// 30 GB a new install needs, nor fill the root with the volume measurement's 3 GiB.
func TestAnInstalledServerNeedsNoFreeSpaceAndSkipsAVolumeThatWouldNotFit(t *testing.T) {
	host := newFakeHost()
	host.filesystems["/var/lib"] = Filesystem{Type: "ext4", SizeBytes: 80e9, FreeBytes: 3 << 30}
	host.files["/etc/fastploy/volumes.json"] = `{"builds":false,"phase":"made"}`
	measured := false
	host.onVolume = func() { measured = true }
	report := run(t, host, Options{Installed: true})
	if !report.Passed {
		t.Fatalf("refused: %v", report.Refusals())
	}
	if measured || report.Fsync == nil || report.Fsync.VolumeP99Micros != nil {
		t.Fatalf("measured inside a volume with 3 GiB free: %+v", report.Fsync)
	}
	if got := report.Checks[len(report.Checks)-1].Value; got != "2.1 ms on the root filesystem, not measured inside a volume: "+
		"3.0 GiB free, 4 GiB needed" {
		t.Fatalf("value %q", got)
	}
	host.facts.CPUs = 1
	if report := run(t, host, Options{Installed: true}); report.Passed {
		t.Fatal("an installed Server with one CPU passed")
	}
}

// A preflight killed in the middle of its volume measurement leaves its directory, a mount or two and loop devices
// behind; the next one takes them apart, inner layer first, and leaves a live preflight's alone.
func TestLeftoversAreTakenApartInnerLayerFirst(t *testing.T) {
	dead := "/var/lib/.fastploy-preflight-volume-41-abc"
	live := "/var/lib/.fastploy-preflight-7-def"
	mounts := []string{"/", "/var/lib/.fastploy-preflight-volume-41-abc/outer",
		"/var/lib/.fastploy-preflight-volume-41-abc/outer/volume", "/var/lib/.fastploy-preflight-7-def/outer", "/srv"}
	loops := map[string]string{
		"/dev/loop3": "/var/lib/.fastploy-preflight-volume-41-abc/outer.img",
		"/dev/loop4": "/var/lib/.fastploy-preflight-volume-41-abc/outer/volume.img",
		"/dev/loop5": "/var/lib/.fastploy-preflight-7-def/outer.img",
		"/dev/loop0": "/var/lib/incus/disks/drill.img",
	}
	alive := func(pid int) bool { return pid == 7 }
	plan := planLeftovers([]string{dead, live}, mounts, loops, alive)
	if !slices.Equal(plan.unmount, []string{"/var/lib/.fastploy-preflight-volume-41-abc/outer/volume",
		"/var/lib/.fastploy-preflight-volume-41-abc/outer"}) {
		t.Fatalf("unmount %v", plan.unmount)
	}
	if !slices.Equal(plan.detach, []string{"/dev/loop4", "/dev/loop3"}) || !slices.Equal(plan.remove, []string{dead}) {
		t.Fatalf("detach %v, remove %v", plan.detach, plan.remove)
	}
}

// An enrolled Server whose volume filesystem was never made, as after an install stopped before step 6, still
// has its volume checks: step 6 or repair may format there, so a device in use must be refused.
func TestTheVolumeChecksAreSkippedOnlyOnceTheFilesystemIsMade(t *testing.T) {
	device := "/dev/disk/by-id/ata-data"
	host := newFakeHost()
	host.exists[device] = true
	host.commands["blockdev --getsize64 "+device] = "107374182400\n"
	host.commands["lsblk --json --paths --output NAME,MAJ:MIN,MOUNTPOINTS"] = `{"blockdevices":[` +
		`{"name":"/dev/sdb","maj:min":"8:16","mountpoints":["/srv/data"]}]}`
	options := Options{Installed: true, VolumeDevice: device, WipeVolumeDevice: true}
	if report := run(t, host, options); report.Passed {
		t.Fatalf("an enrolled Server without a volume filesystem skipped the device checks: %+v", report.Checks)
	}
	for phase, skipped := range map[string]bool{"made": true, "making": false, "kept": false} {
		host.files["/etc/fastploy/volumes.json"] = `{"device":"` + device + `","builds":false,"phase":"` + phase + `"}`
		if report := run(t, host, options); report.Passed != skipped {
			t.Fatalf("phase %s: passed %v, want %v", phase, report.Passed, skipped)
		}
	}
}

func TestALoopDeviceTheKernelAlreadyReleasedCountsAsDetached(t *testing.T) {
	answer := func(err error) func(context.Context, string, ...string) ([]byte, error) {
		return func(_ context.Context, name string, args ...string) ([]byte, error) {
			if name != "losetup" || !slices.Equal(args, []string{"-d", "/dev/loop4"}) {
				t.Fatalf("ran %s %v", name, args)
			}
			return nil, err
		}
	}
	released := errors.New("losetup: exit status 1: losetup: /dev/loop4: detach failed: No such device or address")
	if err := detachLoop(context.Background(), answer(released), "/dev/loop4"); err != nil {
		t.Fatalf("a released loop device: %v", err)
	}
	if err := detachLoop(context.Background(), answer(nil), "/dev/loop4"); err != nil {
		t.Fatal(err)
	}
	busy := errors.New("losetup: /dev/loop4: detach failed: Device or resource busy")
	if err := detachLoop(context.Background(), answer(busy), "/dev/loop4"); err == nil {
		t.Fatal("a busy loop device counted as detached")
	}
}

// Both supported LTS releases pass the OS check; point releases share their VERSION_ID.
func TestEverySupportedUbuntuPasses(t *testing.T) {
	for _, version := range []string{"24.04", "26.04"} {
		if check := checkOS(v1.Facts{OS: v1.OSFacts{ID: "ubuntu", Version: version}}); !check.Passed {
			t.Errorf("Ubuntu %s is refused: %s", version, check.Message())
		}
	}
}
