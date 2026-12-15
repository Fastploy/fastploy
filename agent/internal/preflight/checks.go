package preflight

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	minCPUs = 2
	// minMemoryKiB is "4 GB of memory" counted generously: a 4 GB machine reports a little under 4 GiB.
	minMemoryKiB = 3_800_000
	// minFreeKiB is 30 GB free where the Server's data lives (`df -Pk /var/lib`).
	minFreeKiB = 30_000_000
)

// kernelModules are what the mesh, the firewall, containers and their network, and the volume filesystem need.
var kernelModules = []string{"wireguard", "nf_tables", "overlay", "veth", "loop", "xfs"}

// Port is a port Fastploy binds on every Server: web traffic and the shared public database
// ports for the proxy, and the mesh. AnyAddress is a port Fastploy binds on its own addresses only, the resolver's
// 53: it collides only with a socket bound on every address.
type Port struct {
	Number     int
	Protocol   string
	AnyAddress bool
}

func (p Port) String() string { return fmt.Sprintf("%d/%s", p.Number, p.Protocol) }

var requiredPorts = []Port{
	{80, "tcp", false}, {443, "tcp", false}, {5432, "tcp", false}, {6379, "tcp", false}, {6543, "tcp", false},
	{27017, "tcp", false}, {443, "udp", false}, {51820, "udp", false}, {53, "tcp", true}, {53, "udp", true},
}

// ubuntuVersions are the Ubuntu LTS releases a Server may run, each proven by the distro matrix
// (tools/drills/dr-distros.sh) on its own kernel.
var ubuntuVersions = []string{"24.04", "26.04"}

func checkOS(facts v1.Facts) Check {
	value := facts.OS.ID + " " + facts.OS.Version
	if facts.OS.ID != "ubuntu" || !slices.Contains(ubuntuVersions, facts.OS.Version) {
		return refused(CheckOS, value, "only Ubuntu 24.04 and 26.04 are supported.")
	}
	return passed(CheckOS, value)
}

func checkArchitecture(facts v1.Facts) Check {
	if facts.Arch != "amd64" && facts.Arch != "arm64" {
		return refused(CheckArchitecture, facts.Arch, "only amd64 and arm64 are supported.")
	}
	return passed(CheckArchitecture, facts.Arch)
}

// checkResources counts the free space only for a new install: on an installed Server, and on one that keeps the loop
// file of an earlier install, the loop file holds the root's space by design.
func checkResources(host Host, facts v1.Facts, options Options) Check {
	location := options.DataLocation
	cpus := plural(facts.CPUs, "CPU")
	memory := thousands(facts.MemoryBytes/1024) + " KiB of memory"
	filesystem, err := host.Filesystem(location)
	if err != nil {
		return refused(CheckResources, cpus+", "+memory, fmt.Sprintf("the free space on %s could not be read: %v.", location, err))
	}
	free := fmt.Sprintf("%s KiB free on %s", thousands(filesystem.FreeBytes/1024), location)
	short, needed := []string{}, []string{}
	if facts.CPUs < minCPUs {
		short, needed = append(short, cpus), append(needed, fmt.Sprintf("%d CPUs", minCPUs))
	}
	if facts.MemoryBytes/1024 < minMemoryKiB {
		short, needed = append(short, memory), append(needed, thousands(minMemoryKiB)+" KiB of memory")
	}
	if !options.Installed && !keptLoopFile(host, options) && filesystem.FreeBytes/1024 < minFreeKiB {
		short, needed = append(short, free), append(needed, thousands(minFreeKiB)+" KiB free")
	}
	if len(short) > 0 {
		return refused(CheckResources, strings.Join(short, ", "), "at least "+strings.Join(needed, ", ")+" are needed.")
	}
	return passed(CheckResources, strings.Join([]string{cpus, memory, free}, ", "))
}

// checkUfw refuses an active ufw, whose rules would fight the Agent's own table. A Server without ufw passes.
func checkUfw(ctx context.Context, host Host) Check {
	output, err := host.Run(ctx, "ufw", "status")
	if err != nil || !strings.Contains(string(output), "Status: active") {
		return passed(CheckUfw, "not active")
	}
	return refused(CheckUfw, "active", "Fastploy's firewall replaces it: turn it off with `ufw disable`.")
}

// checkKernelModules loads each module the Server needs, or finds it loaded or built in.
func checkKernelModules(ctx context.Context, host Host) Check {
	missing := []string{}
	for _, module := range kernelModules {
		if host.Exists("/sys/module/" + module) {
			continue
		}
		if _, err := host.Run(ctx, "modprobe", module); err != nil {
			missing = append(missing, module)
		}
	}
	if len(missing) > 0 {
		return refused(CheckKernelModules, strings.Join(missing, ", ")+" cannot be loaded",
			"the mesh, the firewall, containers and the volume filesystem need "+strings.Join(kernelModules, ", ")+".")
	}
	return passed(CheckKernelModules, strings.Join(kernelModules, ", "))
}

func checkClock(facts v1.Facts) Check {
	if !facts.Clock.Synchronized {
		return refused(CheckClock, "not synchronized",
			"the Server bundle's expiry and signed requests need a synchronized clock: `timedatectl set-ntp true`.")
	}
	return passed(CheckClock, "synchronized")
}

func checkPorts(host Host) Check {
	bound, err := boundPorts(host)
	if err != nil {
		return refused(CheckPorts, "unknown", fmt.Sprintf("the bound ports could not be read: %v.", err))
	}
	taken := []string{}
	for _, port := range requiredPorts {
		if slices.ContainsFunc(bound, func(socket Port) bool {
			return socket.Number == port.Number && socket.Protocol == port.Protocol && (socket.AnyAddress || !port.AnyAddress)
		}) {
			taken = append(taken, port.String())
		}
	}
	if len(taken) > 0 {
		return refused(CheckPorts, strings.Join(taken, ", ")+" already bound", "Fastploy needs TCP 80, 443, 5432, "+
			"6379, 6543 and 27017 and UDP 443 and 51820 free, and 53 not bound on every address.")
	}
	return passed(CheckPorts, "free")
}

// boundPorts reads the listening TCP sockets and the bound UDP sockets of /proc/net, each marked when it is bound on
// every address.
func boundPorts(host Host) ([]Port, error) {
	ports := []Port{}
	for _, table := range []struct{ file, protocol, state string }{
		{"/proc/net/tcp", "tcp", "0A"}, {"/proc/net/tcp6", "tcp", "0A"},
		{"/proc/net/udp", "udp", "07"}, {"/proc/net/udp6", "udp", "07"},
	} {
		data, err := host.ReadFile(table.file)
		if err != nil {
			// A kernel without IPv6 has no tcp6 or udp6.
			if strings.HasSuffix(table.file, "6") {
				continue
			}
			return nil, err
		}
		for line := range strings.SplitSeq(string(data), "\n") {
			fields := strings.Fields(line)
			if len(fields) < 4 || fields[3] != table.state {
				continue
			}
			address, hexPort, ok := strings.Cut(fields[1], ":")
			if number, err := strconv.ParseInt(hexPort, 16, 32); ok && err == nil {
				ports = append(ports, Port{int(number), table.protocol, strings.Trim(address, "0") == ""})
			}
		}
	}
	return ports, nil
}

func plural(count int, noun string) string {
	if count == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", count, noun)
}

// thousands prints 3800000 as "3,800,000".
func thousands(value int64) string {
	digits := strconv.FormatInt(value, 10)
	for i := len(digits) - 3; i > 0 && digits[i-1] != '-'; i -= 3 {
		digits = digits[:i] + "," + digits[i:]
	}
	return digits
}
