// Package facts reads what the hello tells the control plane about the Server's host: its
// name, operating system, architecture, size, LAN addresses, clock, volume filesystem, wg0's key and containerd. The rest are
// reported by the items that install them, and are null until then.
package facts

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/mesh"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// maxLAN is how many LAN addresses the hello carries (hello.json allows 64).
const maxLAN = 64

// Interfaces whose addresses are not the Server's own LAN: containers, the cluster's networks, the mesh and VPNs.
var notLAN = []string{"lo", "cni", "flannel", "veth", "docker", "br-", "virbr", "lxc", "wg", "tailscale"}

// Host is where facts are read from; tests point it at a directory and fixed interfaces.
type Host struct {
	// Root is prefixed to /etc and /proc.
	Root string
	// Hostname, Addresses and ClockSynchronized default to the running system's.
	Hostname          func() (string, error)
	Addresses         func() (map[string][]netip.Prefix, error)
	ClockSynchronized func(context.Context) bool
	// VolumeFs reads the volume filesystem's facts, null before install step 6; none when nil.
	VolumeFs func(context.Context) *v1.VolumeFsFacts
	// Mesh reads wg0's facts (agent/internal/mesh), nil before the mesh's key exists; none when Mesh is nil.
	Mesh func() (*v1.MeshFacts, error)
	// Runtime reads Fastploy's containerd's facts, nil before install step 8; none when nil.
	Runtime func(context.Context) *v1.RuntimeFacts
}

// SystemHost reads the running system.
func SystemHost() Host {
	return Host{Root: "/", Hostname: os.Hostname, Addresses: interfaceAddresses, ClockSynchronized: clockSynchronized,
		VolumeFs: volumes.System().Facts, Mesh: (&mesh.Mesh{Paths: mesh.SystemPaths()}).Facts,
		Runtime: (&fpruntime.Containerd{Address: fpruntime.SystemInstallPaths().Socket}).Facts}
}

// Collect reads the host's facts.
func Collect(ctx context.Context, host Host) (v1.Facts, error) {
	hostname, err := host.Hostname()
	if err != nil {
		return v1.Facts{}, fmt.Errorf("the hostname: %w", err)
	}
	release, err := osRelease(filepath.Join(host.Root, "etc/os-release"))
	if err != nil {
		return v1.Facts{}, err
	}
	kernel, err := firstLine(filepath.Join(host.Root, "proc/sys/kernel/osrelease"))
	if err != nil {
		return v1.Facts{}, err
	}
	bootID, err := firstLine(filepath.Join(host.Root, "proc/sys/kernel/random/boot_id"))
	if err != nil {
		return v1.Facts{}, err
	}
	memory, err := memoryBytes(filepath.Join(host.Root, "proc/meminfo"))
	if err != nil {
		return v1.Facts{}, err
	}
	addresses, err := host.Addresses()
	if err != nil {
		return v1.Facts{}, fmt.Errorf("the addresses: %w", err)
	}
	var volumeFs *v1.VolumeFsFacts
	if host.VolumeFs != nil {
		volumeFs = host.VolumeFs(ctx)
	}
	var meshFacts *v1.MeshFacts
	if host.Mesh != nil {
		if meshFacts, err = host.Mesh(); err != nil {
			return v1.Facts{}, fmt.Errorf("the mesh: %w", err)
		}
	}
	var runtimeFacts *v1.RuntimeFacts
	if host.Runtime != nil {
		runtimeFacts = host.Runtime(ctx)
	}
	return v1.Facts{
		Hostname:    hostname,
		OS:          v1.OSFacts{ID: release["ID"], Version: release["VERSION_ID"], Kernel: kernel, BootID: bootID},
		Arch:        runtime.GOARCH,
		CPUs:        runtime.NumCPU(),
		MemoryBytes: memory,
		Addresses:   v1.AddressFacts{LAN: lan(addresses)},
		VolumeFs:    volumeFs,
		Mesh:        meshFacts,
		Runtime:     runtimeFacts,
		Clock:       v1.ClockFacts{Synchronized: host.ClockSynchronized(ctx)},
	}, nil
}

func osRelease(path string) (map[string]string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("the operating system: %w", err)
	}
	values := map[string]string{}
	scanner := bufio.NewScanner(bytes.NewReader(data))
	for scanner.Scan() {
		key, value, ok := strings.Cut(scanner.Text(), "=")
		if ok {
			values[key] = strings.Trim(value, `"'`)
		}
	}
	if values["ID"] == "" {
		return nil, errors.New("the operating system: os-release has no ID")
	}
	return values, nil
}

func firstLine(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	line, _, _ := strings.Cut(string(data), "\n")
	return strings.TrimSpace(line), nil
}

func memoryBytes(path string) (int64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	for line := range strings.SplitSeq(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 3 && fields[0] == "MemTotal:" && fields[2] == "kB" {
			kilobytes, err := strconv.ParseInt(fields[1], 10, 64)
			return kilobytes * 1024, err
		}
	}
	return 0, errors.New("meminfo has no MemTotal")
}

// lan is the private addresses of the Server's own interfaces, as CIDRs, in interface order.
func lan(addresses map[string][]netip.Prefix) []string {
	out := []string{}
	for _, name := range slices.Sorted(maps.Keys(addresses)) {
		if ignored(name) {
			continue
		}
		for _, prefix := range addresses[name] {
			address := prefix.Addr()
			if address.IsPrivate() && !address.IsLoopback() && len(out) < maxLAN {
				out = append(out, prefix.String())
			}
		}
	}
	return out
}

func ignored(name string) bool {
	for _, prefix := range notLAN {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

func interfaceAddresses() (map[string][]netip.Prefix, error) {
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	out := map[string][]netip.Prefix{}
	for _, network := range interfaces {
		if network.Flags&net.FlagUp == 0 {
			continue
		}
		addresses, err := network.Addrs()
		if err != nil {
			continue
		}
		for _, address := range addresses {
			if prefix, err := netip.ParsePrefix(address.String()); err == nil {
				out[network.Name] = append(out[network.Name], prefix)
			}
		}
	}
	return out, nil
}

// clockSynchronized asks systemd whether NTP synchronized the clock, as the security report does.
func clockSynchronized(ctx context.Context) bool {
	output, err := exec.CommandContext(ctx, "timedatectl", "show", "-p", "NTPSynchronized", "--value").Output()
	return err == nil && strings.TrimSpace(string(output)) == "yes"
}
