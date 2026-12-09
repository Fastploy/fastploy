package runtime

import (
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// The pressure thresholds: under 100 MiB of memory available, under 10% of the disk free, and PIDs over 90%.
const (
	memoryAvailableMin = 100 << 20
	diskAvailableMin   = 0.10
	pidsTakenMax       = 0.90
)

// stateDir is the filesystem whose free space counts; / when it does not exist.
const stateDir = "/var/lib/fastploy"

// ReadPressure reads what the Server runs short of from /proc and statfs. A reading that fails counts as no pressure.
func ReadPressure() v1.RuntimePressure {
	return v1.RuntimePressure{Memory: memoryPressure(), Disk: diskPressure(), PIDs: pidsPressure()}
}

func memoryPressure() bool {
	data, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return false
	}
	available, ok := meminfoBytes(string(data), "MemAvailable:")
	return ok && available < memoryAvailableMin
}

func diskPressure() bool {
	path := stateDir
	if _, err := os.Stat(path); err != nil {
		path = "/"
	}
	var stat unix.Statfs_t
	if err := unix.Statfs(path, &stat); err != nil {
		return false
	}
	return diskShort(stat.Bavail, stat.Blocks)
}

func diskShort(available, total uint64) bool {
	return total > 0 && float64(available) < diskAvailableMin*float64(total)
}

func pidsPressure() bool {
	loadavg, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return false
	}
	pidMax, err := os.ReadFile("/proc/sys/kernel/pid_max")
	if err != nil {
		return false
	}
	return pidsShort(string(loadavg), string(pidMax))
}

// pidsShort is whether the tasks /proc/loadavg counts (its fourth field, after the '/') take over 90% of pid_max.
func pidsShort(loadavg, pidMax string) bool {
	fields := strings.Fields(loadavg)
	if len(fields) < 4 {
		return false
	}
	_, total, found := strings.Cut(fields[3], "/")
	if !found {
		return false
	}
	taken, err := strconv.ParseInt(total, 10, 64)
	if err != nil {
		return false
	}
	limit, err := strconv.ParseInt(strings.TrimSpace(pidMax), 10, 64)
	if err != nil || limit <= 0 {
		return false
	}
	return float64(taken) > pidsTakenMax*float64(limit)
}
