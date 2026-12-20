package runtime

import (
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// The pressure thresholds: under 100 MiB of memory available, under 10% of the volume filesystem free, and PIDs over
// 90%. The root is short of disk under the free space at which the Agent's image collection starts (collectThresholds).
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

// diskPressure is whether the root runs into its reserve or the volume filesystem is short. The root's share of the
// disk says nothing alone: in loop mode the volume filesystem's file, preallocated whole, counts as used there from the
// start, so a root 90% full can be a Server with little on it.
func diskPressure() bool {
	free, reserve, err := volumes.System().RootSpace()
	return (err == nil && rootShort(free, reserve)) || volumesShort(volumes.SystemPaths())
}

// rootShort is whether the root's free space is under the point where image collection starts: the reserve, which
// holds the system, the image store and the logs, is then nearly used up.
func rootShort(free, reserve int64) bool {
	start, _ := collectThresholds(reserve)
	return free < start
}

// volumesShort is whether the volume filesystem, when it is mounted (from its loop file or a named device), has under
// 10% free. A Server without one has nothing to report.
func volumesShort(paths volumes.Paths) bool {
	root, rootOK := statSpace(paths.Root)
	mounted, mountedOK := statSpace(paths.Mount)
	if !rootOK || !mountedOK || mounted.device == root.device {
		return false
	}
	var stat unix.Statfs_t
	if err := unix.Statfs(paths.Mount, &stat); err != nil {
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
