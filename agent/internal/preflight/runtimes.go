package preflight

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/netip"
	"path/filepath"
	"slices"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/firewall"
)

// cgroupRoot is where systemd mounts the cgroup hierarchy. Fastploy's containers are limited and measured through
// cgroup v2's files (cpu.max, cpu.weight, memory.max, pids.max, io.stat), which only the unified hierarchy has.
const cgroupRoot = "/sys/fs/cgroup"

var cgroupControllers = []string{"cpu", "io", "memory", "pids"}

// fastployDirectories hold Fastploy's containerd (its root, state and socket), its identity, volumes and configuration.
// Another container runtime may run beside it as long as none of its own directories or sockets is one of these, inside
// one, or holds one.
var fastployDirectories = []string{"/var/lib/fastploy", "/run/fastploy", "/etc/fastploy"}

// containerRange is the Compute's container network, which no network of the Server may sit inside.
var containerRange = netip.MustParsePrefix(firewall.ContainerRange)

const (
	dockerConfig     = "/etc/docker/daemon.json"
	snapDockerConfig = "/var/snap/docker/current/config/daemon.json"
	containerdConfig = "/etc/containerd/config.toml"
)

// checkCgroups refuses a Server booted on cgroup v1 or the hybrid hierarchy, and one whose root cgroup lacks a
// controller Fastploy limits or measures containers with.
func checkCgroups(host Host) Check {
	filesystem, err := host.Filesystem(cgroupRoot)
	if err != nil {
		return refused(CheckCgroups, "unknown", fmt.Sprintf("%s could not be read: %v.", cgroupRoot, err))
	}
	if filesystem.Type != "cgroup2" {
		return refused(CheckCgroups, cgroupRoot+" is "+filesystem.Type+", not cgroup v2",
			"Fastploy's containers need the unified cgroup v2 hierarchy: remove systemd.unified_cgroup_hierarchy=0 "+
				"from the kernel's command line and reboot.")
	}
	data, err := host.ReadFile(cgroupRoot + "/cgroup.controllers")
	if err != nil {
		return refused(CheckCgroups, "unified", fmt.Sprintf("its controllers could not be read: %v.", err))
	}
	available := strings.Fields(string(data))
	missing := slices.DeleteFunc(slices.Clone(cgroupControllers), func(name string) bool {
		return slices.Contains(available, name)
	})
	if len(missing) > 0 {
		return refused(CheckCgroups, "unified, without "+strings.Join(missing, ", "),
			"Fastploy limits and measures containers with the "+strings.Join(cgroupControllers, ", ")+" controllers.")
	}
	return passed(CheckCgroups, "unified, with "+strings.Join(cgroupControllers, ", "))
}

// containerRuntime is another container runtime the Server has, by the directories and sockets it uses and the
// address ranges it is told to give its networks.
type containerRuntime struct {
	name   string
	paths  []namedValue
	ranges []namedValue
}

// namedValue is a setting of another runtime's configuration and its value, as a refusal names it.
type namedValue struct{ setting, value string }

// dockerDaemon is what /etc/docker/daemon.json sets that could meet Fastploy's own.
type dockerDaemon struct {
	DataRoot   string       `json:"data-root"`
	ExecRoot   string       `json:"exec-root"`
	Containerd string       `json:"containerd"`
	Hosts      []string     `json:"hosts"`
	Bip        string       `json:"bip"`
	FixedCIDR  string       `json:"fixed-cidr"`
	Pools      []dockerPool `json:"default-address-pools"`
}

type dockerPool struct {
	Base string `json:"base"`
}

// dockerInstall is one way Docker comes onto a Server: the distribution's or Docker's packages, configured in
// /etc/docker and docker.service's drop-ins, or the snap, configured in its own daemon.json.
type dockerInstall struct {
	name, config, unit, dataRoot, execRoot string
	markers                                []string
}

var dockerInstalls = []dockerInstall{
	{name: "Docker", config: dockerConfig, unit: "docker.service", dataRoot: "/var/lib/docker",
		execRoot: "/run/docker", markers: []string{dockerConfig, "/usr/bin/dockerd"}},
	{name: "snap Docker", config: snapDockerConfig, dataRoot: "/var/snap/docker/common/var-lib-docker",
		execRoot: "/run/snap.docker", markers: []string{snapDockerConfig, "/snap/bin/docker"}},
}

// otherRuntimes are Docker and a distribution's containerd, when the Server has them: their configuration, or their
// defaults where it sets nothing.
func otherRuntimes(ctx context.Context, host Host) ([]containerRuntime, error) {
	runtimes := []containerRuntime{}
	for _, install := range dockerInstalls {
		if !slices.ContainsFunc(install.markers, host.Exists) {
			continue
		}
		docker, err := dockerRuntime(ctx, host, install)
		if err != nil {
			return nil, err
		}
		runtimes = append(runtimes, docker)
	}
	if host.Exists(containerdConfig) || host.Exists("/usr/bin/containerd") {
		runtimes = append(runtimes, containerdRuntime(host))
	}
	return runtimes, nil
}

// dockerRuntime is Docker's directories, sockets and address ranges: daemon.json's, then the flags dockerd starts with,
// which a drop-in for docker.service may add, then the defaults.
func dockerRuntime(ctx context.Context, host Host, install dockerInstall) (containerRuntime, error) {
	daemon := dockerDaemon{}
	if data, err := host.ReadFile(install.config); err == nil {
		if err := json.Unmarshal(data, &daemon); err != nil {
			return containerRuntime{}, fmt.Errorf("%s: %w", install.config, err)
		}
	}
	if install.unit != "" {
		if unit, err := host.Run(ctx, "systemctl", "cat", install.unit); err == nil {
			applyFlags(&daemon, dockerdArguments(string(unit)))
		}
	}
	docker := containerRuntime{name: install.name, paths: []namedValue{
		{"data-root", cmp.Or(daemon.DataRoot, install.dataRoot)},
		{"exec-root", cmp.Or(daemon.ExecRoot, install.execRoot)},
	}}
	if daemon.Containerd != "" {
		docker.paths = append(docker.paths, namedValue{"containerd", daemon.Containerd})
	}
	for _, address := range daemon.Hosts {
		if socket, ok := strings.CutPrefix(address, "unix://"); ok {
			docker.paths = append(docker.paths, namedValue{"hosts", socket})
		}
	}
	for _, configured := range []namedValue{{"bip", daemon.Bip}, {"fixed-cidr", daemon.FixedCIDR}} {
		if configured.value != "" {
			docker.ranges = append(docker.ranges, configured)
		}
	}
	for _, pool := range daemon.Pools {
		docker.ranges = append(docker.ranges, namedValue{"default-address-pools", pool.Base})
	}
	return docker, nil
}

// dockerdArguments is the last ExecStart= of a unit as `systemctl cat` prints it, the unit and its drop-ins in order,
// split into arguments. A drop-in clears ExecStart= before it sets its own.
func dockerdArguments(unit string) []string {
	command := ""
	for line := range strings.SplitSeq(strings.ReplaceAll(unit, "\\\n", " "), "\n") {
		if value, ok := strings.CutPrefix(strings.TrimSpace(line), "ExecStart="); ok {
			command = value
		}
	}
	return strings.Fields(command)
}

// applyFlags lays dockerd's flags over daemon.json's settings: --data-root /srv/docker and --data-root=/srv/docker.
func applyFlags(daemon *dockerDaemon, arguments []string) {
	for index := 0; index < len(arguments); index++ {
		flag, value, inline := strings.Cut(arguments[index], "=")
		if !inline && index+1 < len(arguments) {
			value = arguments[index+1]
		}
		known := true
		switch flag {
		case "--data-root", "-g", "--graph":
			daemon.DataRoot = value
		case "--exec-root":
			daemon.ExecRoot = value
		case "--containerd":
			daemon.Containerd = value
		case "-H", "--host":
			daemon.Hosts = append(daemon.Hosts, value)
		case "--bip":
			daemon.Bip = value
		case "--fixed-cidr":
			daemon.FixedCIDR = value
		case "--default-address-pool":
			for setting := range strings.SplitSeq(value, ",") {
				if base, ok := strings.CutPrefix(setting, "base="); ok {
					daemon.Pools = append(daemon.Pools, dockerPool{Base: base})
				}
			}
		default:
			known = false
		}
		if known && !inline {
			index++
		}
	}
}

// containerdRuntime reads root and state, and [grpc]'s address, from containerd's TOML configuration line by line:
// the three settings are plain strings in every version of its format.
func containerdRuntime(host Host) containerRuntime {
	settings := map[string]string{"root": "/var/lib/containerd", "state": "/run/containerd",
		"grpc.address": "/run/containerd/containerd.sock"}
	data, _ := host.ReadFile(containerdConfig)
	section := ""
	for line := range strings.SplitSeq(string(data), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") {
			name, _, _ := strings.Cut(strings.TrimLeft(line, "["), "]")
			section = strings.TrimSpace(name)
			continue
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		if section != "" {
			key = section + "." + key
		}
		if _, known := settings[key]; known {
			settings[key] = tomlString(value)
		}
	}
	return containerRuntime{name: "containerd", paths: []namedValue{
		{"root", settings["root"]}, {"state", settings["state"]}, {"grpc.address", settings["grpc.address"]},
	}}
}

// tomlString is a TOML value written as a string, without the comment that may follow it: "/run/x" # where.
func tomlString(value string) string {
	value = strings.TrimSpace(value)
	if value != "" && (value[0] == '"' || value[0] == '\'') {
		if end := strings.IndexByte(value[1:], value[0]); end >= 0 {
			return value[1 : end+1]
		}
	}
	value, _, _ = strings.Cut(value, "#")
	return strings.TrimSpace(value)
}

// checkRuntimes accepts Docker and another containerd: Fastploy's containerd has its own root,
// state and socket. It refuses one configured to use those, or a directory that holds them.
func checkRuntimes(ctx context.Context, host Host) Check {
	runtimes, err := otherRuntimes(ctx, host)
	if err != nil {
		return refused(CheckRuntimes, "unknown", fmt.Sprintf("the configuration could not be read: %v.", err))
	}
	if len(runtimes) == 0 {
		return passed(CheckRuntimes, "none")
	}
	found, collisions := []string{}, []string{}
	for _, runtime := range runtimes {
		paths := []string{}
		for _, path := range runtime.paths {
			paths = append(paths, path.value)
			if collides(path.value) {
				collisions = append(collisions, fmt.Sprintf("%s's %s %s", runtime.name, path.setting, path.value))
			}
		}
		found = append(found, runtime.name+" ("+strings.Join(paths, ", ")+")")
	}
	if len(collisions) > 0 {
		return refused(CheckRuntimes, strings.Join(collisions, ", "), "Fastploy's containerd keeps "+
			strings.Join(fastployDirectories, ", ")+" to itself: point the other runtime elsewhere.")
	}
	return passed(CheckRuntimes, strings.Join(found, ", "))
}

// collides says whether path is one of Fastploy's directories, inside one, or holds one. /var/run is a link to /run.
func collides(path string) bool {
	path = filepath.Clean(path)
	if rest, ok := strings.CutPrefix(path, "/var/run"); ok && (rest == "" || rest[0] == '/') {
		path = "/run" + rest
	}
	return slices.ContainsFunc(fastployDirectories, func(directory string) bool {
		return within(path, directory) || within(directory, path)
	})
}

func within(path, directory string) bool {
	return path == directory || strings.HasPrefix(path, strings.TrimSuffix(directory, "/")+"/")
}

// checkAddresses refuses a network of the Server inside the container network, in every routing table: an address of
// any interface (the local table lists each), a route at /16 or narrower that overlaps the range, a route whose gateway
// lies inside it, and Docker's configured bridge or address pools over it. A wider route, a 10.0.0.0/8 LAN, leaves
// 10.42.0.0/16 to the more specific routes Fastploy adds, unless its gateway sits inside.
func checkAddresses(ctx context.Context, host Host) Check {
	routes, err := routesOf(ctx, host)
	if err != nil {
		return refused(CheckAddresses, "unknown", fmt.Sprintf("the routes could not be read: %v.", err))
	}
	taken := []string{}
	add := func(item string) {
		if !slices.Contains(taken, item) {
			taken = append(taken, item)
		}
	}
	for _, route := range routes {
		where := route.where()
		switch {
		case route.Type == "broadcast":
			// Derived from an address of the Server, which its local route already names.
		case route.Type == "local" && containerRange.Contains(route.prefix.Addr()):
			add(fmt.Sprintf("address %s%s", route.prefix.Addr(), where))
		case route.Type != "local" && route.prefix.Bits() >= containerRange.Bits() && route.prefix.Overlaps(containerRange):
			add(fmt.Sprintf("route %s%s", route.prefix, where))
		}
		for _, hop := range route.hops() {
			if gateway, err := netip.ParseAddr(hop.Gateway); err == nil && containerRange.Contains(gateway) {
				add(fmt.Sprintf("gateway %s%s", gateway, hop.where(route.Table)))
			}
		}
	}
	runtimes, _ := otherRuntimes(ctx, host)
	for _, runtime := range runtimes {
		for _, configured := range runtime.ranges {
			prefix, err := netip.ParsePrefix(configured.value)
			if err == nil && prefix.Overlaps(containerRange) {
				add(fmt.Sprintf("%s's %s %s", runtime.name, configured.setting, configured.value))
			}
		}
	}
	if len(taken) > 0 {
		return refused(CheckAddresses, strings.Join(taken, ", "),
			"Fastploy's containers use "+containerRange.String()+": move those networks out of it.")
	}
	return passed(CheckAddresses, containerRange.String()+" is free")
}

// ipRoute is one route of `ip -json -4 route show table all`: its type (empty for unicast, "local" for an address of
// the Server), destination ("default", an address, or a prefix), device, gateway or next hops, and table (empty for
// main).
type ipRoute struct {
	Type     string  `json:"type"`
	Dst      string  `json:"dst"`
	Dev      string  `json:"dev"`
	Gateway  string  `json:"gateway"`
	Table    string  `json:"table"`
	Nexthops []ipHop `json:"nexthops"`
	prefix   netip.Prefix
}

type ipHop struct {
	Gateway string `json:"gateway"`
	Dev     string `json:"dev"`
}

// hops are the route's next hops: its own gateway, or each of a multipath route's.
func (r ipRoute) hops() []ipHop {
	if len(r.Nexthops) > 0 {
		return r.Nexthops
	}
	return []ipHop{{Gateway: r.Gateway, Dev: r.Dev}}
}

func (r ipRoute) where() string { return ipHop{Dev: r.Dev}.where(r.Table) }

// where names the device and, outside the main table, the table: " on ens10", " on wg1 in table 52".
func (h ipHop) where(table string) string {
	where := ""
	if h.Dev != "" {
		where = " on " + h.Dev
	}
	if table != "" && table != "main" {
		where += " in table " + table
	}
	return where
}

// routesOf reads every IPv4 routing table, the local table with the Server's own addresses included, so an address
// on any interface and a route that policy routing consults before the main table are both seen.
func routesOf(ctx context.Context, host Host) ([]ipRoute, error) {
	output, err := host.Run(ctx, "ip", "-json", "-4", "route", "show", "table", "all")
	if err != nil {
		return nil, err
	}
	routes := []ipRoute{}
	if err := json.Unmarshal(output, &routes); err != nil {
		return nil, fmt.Errorf("ip route's output: %w", err)
	}
	read := routes[:0]
	for _, route := range routes {
		switch {
		case route.Dst == "default":
			route.prefix = netip.PrefixFrom(netip.IPv4Unspecified(), 0)
		case strings.Contains(route.Dst, "/"):
			prefix, err := netip.ParsePrefix(route.Dst)
			if err != nil {
				continue
			}
			route.prefix = prefix.Masked()
		default:
			address, err := netip.ParseAddr(route.Dst)
			if err != nil {
				continue
			}
			route.prefix = netip.PrefixFrom(address, address.BitLen())
		}
		read = append(read, route)
	}
	return read, nil
}
