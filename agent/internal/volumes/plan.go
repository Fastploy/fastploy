// Package volumes is the volume filesystem: one XFS filesystem with reflink, at /var/lib/fastploy/volumes, on a named
// device or on a preallocated loop file on the root filesystem, which holds every volume's image. Install step 6 makes
// it, fastploy-volumes.service attaches and mounts it at boot, and `volumes.grow` grows it. The loop file leaves a
// reserve on the root for what lives there beside it: the system, containerd's image store and container logs.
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

// Reserve is the space loop mode leaves free on a root of rootBytes: max(20 GiB, 25% of the root), or max(40 GiB, 40%)
// with the Builds role, whose BuildKit cache lives on the root too. It holds the system, container logs and
// containerd's image store (/var/lib/fastploy/containerd), which grows with every image the Server pulls and which the
// Agent's image collection keeps within it. The preallocated loop file counts as used on the root, so that
// collection follows the reserve, never a share of the disk. Growth keeps the reserve too: XFS never shrinks,
// so space the loop file takes is never given back to the image store.
func Reserve(rootBytes int64, builds bool) int64 {
	if builds {
		return max(40*GiB, rootBytes*2/5)
	}
	return max(20*GiB, rootBytes/4)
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
