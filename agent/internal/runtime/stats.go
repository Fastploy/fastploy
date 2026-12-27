package runtime

import (
	"bufio"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// CgroupRoot is the cgroup v2 directory containerd puts Fastploy's containers in: /<namespace>/<id>.
const CgroupRoot = "/sys/fs/cgroup/" + Namespace

// userHzMicros is the unit of /proc/stat's CPU times in microseconds, 1/100 s on every Linux the kernel exposes it to.
const userHzMicros = 10_000

// StatsPaths are where Stats reads: the containers' cgroups, the host's proc and sys file systems, the staged volumes
// (<Volumes>/<volume>), and the disks: the filesystem of Disk.Root and the volume filesystem at Disk.Mount, on its own
// device or on Disk.LoopFile.
type StatsPaths struct {
	Cgroups string
	Proc    string
	Sys     string
	Volumes string
	Disk    volumes.Paths
	// Link names a container's host end of its veth (netstack.HostName); nil reads no network counters.
	Link func(id string) string
}

// SystemStatsPaths are the running Server's, without Link, which the container network sets.
func SystemStatsPaths() StatsPaths {
	return StatsPaths{Cgroups: CgroupRoot, Proc: "/proc", Sys: "/sys", Volumes: volumes.StagingDirectory,
		Disk: volumes.SystemPaths()}
}

// StatsContainer is a running container Stats reads: its ID, when its run started, and the volumes it binds.
type StatsContainer struct {
	ID        string
	StartedAt *time.Time
	Volumes   []string
}

// Stats reads the Server's counters and gauges, and each running container's. A container whose cgroup is gone, as
// when it stopped meanwhile, is left out; a figure that cannot be read is 0.
func Stats(paths StatsPaths, containers []StatsContainer, now time.Time) v1.RuntimeStats {
	stats := v1.RuntimeStats{At: now.UTC(), Server: serverStats(paths), Containers: []v1.ContainerStats{}}
	for _, container := range containers {
		if read, ok := containerStats(paths, container); ok {
			stats.Containers = append(stats.Containers, read)
		}
	}
	return stats
}

func serverStats(paths StatsPaths) v1.ServerStats {
	procStat, _ := os.ReadFile(filepath.Join(paths.Proc, "stat"))
	meminfo, _ := os.ReadFile(filepath.Join(paths.Proc, "meminfo"))
	busy, booted := cpuTimes(string(procStat))
	total, _ := meminfoBytes(string(meminfo), "MemTotal:")
	available, _ := meminfoBytes(string(meminfo), "MemAvailable:")
	rx, tx := physicalTraffic(filepath.Join(paths.Sys, "class", "net"))
	used, capacity := serverDisk(paths.Disk)
	return v1.ServerStats{BootedAt: booted, CPUUsageMicros: busy * userHzMicros, MemoryBytes: max(0, total-available),
		NetworkRxBytes: rx, NetworkTxBytes: tx, DiskUsedBytes: used, DiskCapacityBytes: capacity}
}

// cpuTimes reads /proc/stat: the time all CPUs were busy, in USER_HZ, and the boot time (btime). Busy is user, nice,
// system, irq and softirq; idle, iowait and steal (time the hypervisor gave others) are not, and guest is in user.
func cpuTimes(procStat string) (int64, time.Time) {
	var busy int64
	var booted time.Time
	for line := range strings.SplitSeq(procStat, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		switch fields[0] {
		case "cpu":
			for _, index := range []int{1, 2, 3, 6, 7} {
				if index < len(fields) {
					n, _ := strconv.ParseInt(fields[index], 10, 64)
					busy += n
				}
			}
		case "btime":
			if seconds, err := strconv.ParseInt(fields[1], 10, 64); err == nil {
				booted = time.Unix(seconds, 0).UTC()
			}
		}
	}
	return busy, booted
}

// meminfoBytes is a /proc/meminfo field, such as "MemAvailable:", in bytes.
func meminfoBytes(meminfo, key string) (int64, bool) {
	scanner := bufio.NewScanner(strings.NewReader(meminfo))
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 2 || fields[0] != key {
			continue
		}
		kib, err := strconv.ParseInt(fields[1], 10, 64)
		if err != nil {
			return 0, false
		}
		return kib * 1024, true
	}
	return 0, false
}

// physicalTraffic sums the bytes received and sent by the interfaces backed by a device: the Server's own network,
// which wg0's tunnels, the containers' veths and the loopback cross only as what they send through it.
func physicalTraffic(dir string) (int64, int64) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, 0
	}
	var rx, tx int64
	for _, entry := range entries {
		link := filepath.Join(dir, entry.Name())
		if _, err := os.Stat(filepath.Join(link, "device")); err != nil {
			continue
		}
		rx += readNumber(filepath.Join(link, "statistics", "rx_bytes"))
		tx += readNumber(filepath.Join(link, "statistics", "tx_bytes"))
	}
	return rx, tx
}

// space is a filesystem's bytes in use and its size, and the device it is on.
type space struct {
	used, capacity int64
	device         uint64
}

func statSpace(path string) (space, bool) {
	var fs unix.Statfs_t
	var st unix.Stat_t
	if unix.Statfs(path, &fs) != nil || unix.Stat(path, &st) != nil {
		return space{}, false
	}
	block := int64(fs.Bsize)
	return space{used: (int64(fs.Blocks) - int64(fs.Bfree)) * block, capacity: int64(fs.Blocks) * block,
		device: uint64(st.Dev)}, true
}

// serverDisk reads the filesystem of the root and the volume filesystem, when it is mounted.
func serverDisk(paths volumes.Paths) (int64, int64) {
	root, ok := statSpace(paths.Root)
	if !ok {
		return 0, 0
	}
	var volumeFS *space
	if mounted, ok := statSpace(paths.Mount); ok && mounted.device != root.device {
		held, _ := volumes.Volumes{Host: volumes.SystemHost(), Paths: paths}.HeldBytes()
		mounted.used = max(mounted.used-held, 0)
		volumeFS = &mounted
	}
	var loopFile *int64
	var st unix.Stat_t
	if unix.Stat(paths.LoopFile, &st) == nil {
		allocated := int64(st.Blocks) * 512
		loopFile = &allocated
	}
	return diskOf(root, volumeFS, loopFile)
}

// diskOf is the Server's disk: the root's, and the volume filesystem's when mounted. A loop file takes more of the root
// than the Volumes hold, so they count by what they hold; on a device of its own, both add up.
func diskOf(root space, volumeFS *space, loopFile *int64) (int64, int64) {
	switch {
	case volumeFS == nil:
		return root.used, root.capacity
	case loopFile != nil:
		return max(0, root.used-*loopFile+volumeFS.used), root.capacity
	default:
		return root.used + volumeFS.used, root.capacity + volumeFS.capacity
	}
}

func containerStats(paths StatsPaths, container StatsContainer) (v1.ContainerStats, bool) {
	dir := filepath.Join(paths.Cgroups, container.ID)
	cpu, err := os.ReadFile(filepath.Join(dir, "cpu.stat"))
	if err != nil {
		return v1.ContainerStats{}, false
	}
	memory := readNumber(filepath.Join(dir, "memory.current"))
	memoryStat, _ := os.ReadFile(filepath.Join(dir, "memory.stat"))
	ioStat, _ := os.ReadFile(filepath.Join(dir, "io.stat"))
	read, written := ioBytes(string(ioStat))
	stats := v1.ContainerStats{ID: container.ID, StartedAt: container.StartedAt,
		CPUUsageMicros: cgroupValue(string(cpu), "usage_usec"),
		MemoryBytes:    max(0, memory-cgroupValue(string(memoryStat), "inactive_file")),
		Pids:           int(readNumber(filepath.Join(dir, "pids.current"))), IOReadBytes: read, IOWriteBytes: written,
		Volumes: volumeStats(paths.Volumes, container.Volumes)}
	if limit, err := os.ReadFile(filepath.Join(dir, "memory.max")); err == nil {
		if value, err := strconv.ParseInt(strings.TrimSpace(string(limit)), 10, 64); err == nil {
			stats.MemoryLimitBytes = &value
		}
	}
	if paths.Link != nil {
		stats.NetworkRxBytes, stats.NetworkTxBytes = vethTraffic(filepath.Join(paths.Sys, "class", "net",
			paths.Link(container.ID)))
	}
	return stats, true
}

// ioBytes sums io.stat's rbytes and wbytes over every device.
func ioBytes(ioStat string) (int64, int64) {
	var read, written int64
	for line := range strings.SplitSeq(ioStat, "\n") {
		for _, field := range strings.Fields(line) {
			key, value, _ := strings.Cut(field, "=")
			n, _ := strconv.ParseInt(value, 10, 64)
			switch key {
			case "rbytes":
				read += n
			case "wbytes":
				written += n
			}
		}
	}
	return read, written
}

// vethTraffic is what the container received and sent, read on its veth's host end, which sends what the container
// receives; nil when the container has no veth.
func vethTraffic(link string) (*int64, *int64) {
	if _, err := os.Stat(link); err != nil {
		return nil, nil
	}
	received := readNumber(filepath.Join(link, "statistics", "tx_bytes"))
	sent := readNumber(filepath.Join(link, "statistics", "rx_bytes"))
	return &received, &sent
}

// volumeStats reads each staged volume's filesystem; one that is not mounted is left out.
func volumeStats(dir string, names []string) []v1.VolumeStats {
	stats := []v1.VolumeStats{}
	for _, name := range names {
		if fs, ok := statSpace(filepath.Join(dir, name)); ok {
			stats = append(stats, v1.VolumeStats{Volume: name, UsedBytes: fs.used, CapacityBytes: fs.capacity})
		}
	}
	return stats
}

func readNumber(path string) int64 {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0
	}
	n, _ := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64)
	return n
}

// cgroupValue is a key's number in a cgroup file of `key value` lines, or 0.
func cgroupValue(data, key string) int64 {
	for line := range strings.SplitSeq(data, "\n") {
		name, value, ok := strings.Cut(line, " ")
		if ok && name == key {
			n, _ := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
			return n
		}
	}
	return 0
}
