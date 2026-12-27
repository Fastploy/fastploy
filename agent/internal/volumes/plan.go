// Package volumes is the volume filesystem: one XFS filesystem with reflink, at /var/lib/fastploy/volumes, on a named
// device or on a loop file on the root filesystem, which holds every volume's image. Install step 6 makes it,
// fastploy-volumes.service attaches and mounts it at boot, and the Agent has the loop file take only what the Volumes
// use (Keeper). It leaves a reserve on the root for what lives there beside it: the system, containerd's image store
// and container logs.
package volumes

import (
	"fmt"
	"path/filepath"
	"strings"
)

const (
	// GiB is a gibibyte, the unit loop files are sized in.
	GiB = int64(1) << 30
	// MinBytes is the smallest volume filesystem, on a named device or a loop file.
	MinBytes = 20 * GiB
	// ByIDDirectory is where a named device must be given from: its name there never changes.
	ByIDDirectory = "/dev/disk/by-id"
	// Label is the volume filesystem's XFS label, by which a filesystem install made is told from any other.
	Label = "fastploy-vol"
)

// Reserve is the free space of a root of rootBytes that no Volume is promised: 10% of it, from 10 to 50 GiB, or twice
// that with the Builds role, whose BuildKit cache lives on the root too. It is there for the next images, logs and
// whatever else the Server writes; what is there already does not count against it.
func Reserve(rootBytes int64, builds bool) int64 {
	reserve := min(max(rootBytes/10, 10*GiB), 50*GiB)
	if builds {
		return 2 * reserve
	}
	return reserve
}

// LoopPlan is loop mode's sizes on the root filesystem: its size, its free space, the reserve and the loop file, the
// free space less the reserve rounded down to a GiB.
type LoopPlan struct {
	RootBytes    int64 `json:"rootBytes"`
	FreeBytes    int64 `json:"freeBytes"`
	ReserveBytes int64 `json:"reserveBytes"`
	LoopBytes    int64 `json:"loopBytes"`
}

// PlanLoop computes loop mode's sizes.
func PlanLoop(rootBytes, freeBytes int64, builds bool) LoopPlan {
	reserve := Reserve(rootBytes, builds)
	loop := max(freeBytes-reserve, 0) / GiB * GiB
	return LoopPlan{RootBytes: rootBytes, FreeBytes: freeBytes, ReserveBytes: reserve, LoopBytes: loop}
}

// Shortfall is how much the loop file lacks of the 20 GiB loop mode needs, 0 when it has them.
func (p LoopPlan) Shortfall() int64 { return max(MinBytes-p.LoopBytes, 0) }

// CheckDevicePath refuses a named device given other than as a link directly in /dev/disk/by-id/: nothing else
// names the same disk after a reboot, and a path that leaves that directory ("..") could name any device.
func CheckDevicePath(device string) error {
	name := strings.TrimPrefix(device, ByIDDirectory+"/")
	if name == device || name == "" || filepath.Clean(device) != device || filepath.Dir(device) != ByIDDirectory ||
		name == "." || name == ".." {
		return fmt.Errorf("name it by its %s/ path, which never changes", ByIDDirectory)
	}
	return nil
}

// Gibs prints a size in GiB with one decimal, "37.5 GiB".
func Gibs(bytes int64) string {
	return fmt.Sprintf("%.1f GiB", float64(bytes)/float64(GiB))
}
