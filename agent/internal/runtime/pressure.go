package runtime

import (
	"os"
	"strconv"
	"strings"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// The pressure thresholds: under 100 MiB of memory available, under 10% of the Volumes' room free, and PIDs over 90%.
// The root's is its reserve's (rootShort).
const (
	memoryAvailableMin = 100 << 20
	diskAvailableMin   = 0.10
	pidsTakenMax       = 0.90
)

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
	free, reserve, err := volumes.System().RootSpace()
	return (err == nil && rootShort(free, reserve)) || volumesShort(volumes.System())
}

// rootShort is whether half of the root's reserve is gone: every unused image was removed before that.
func rootShort(free, reserve int64) bool { return free < reserve/2 }

// volumesShort is whether Volumes have under 10% of their room left. A Server whose volume filesystem is not mounted
// has nothing to report.
func volumesShort(filesystem volumes.Volumes) bool {
	root, rootOK := statSpace(filesystem.Paths.Root)
	mounted, mountedOK := statSpace(filesystem.Paths.Mount)
	if !rootOK || !mountedOK || mounted.device == root.device {
		return false
	}
	room, err := filesystem.Space()
	return err == nil && diskShort(room.FreeBytes, room.SizeBytes)
}

func diskShort(available, total int64) bool {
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
