package image

import (
	"errors"
	"fmt"
	"math"
	"strconv"
)

const (
	mib = int64(1) << 20
	gib = int64(1) << 30
	// minVolumeBytes is the smallest XFS mkfs.xfs makes (300 MB since xfsprogs 5.19), rounded up to a MiB.
	minVolumeBytes = 300 * mib
	// defaultVolumeBytes is the size of a new volume whose request names none.
	defaultVolumeBytes = 1 * gib
	// sizeStep keeps every image a whole number of the loop device's 4096-byte sectors, and of the outer XFS's blocks.
	sizeStep = mib
)

// ErrOutOfRange is a size no volume can have.
var ErrOutOfRange = errors.New("the size is out of range")

// Size is a volume's requested size: at least Required bytes (the default size, or a clone's source's, when 0), and at
// most Limit (no limit when 0).
type Size struct {
	Required, Limit int64
}

// volumeSize is the size of the image a request gets: the required bytes (or floor when none are required, or the
// default when floor is 0) rounded up to a MiB and to the XFS minimum, refused when that passes the limit. floor is
// the source's size for a clone or a restore, which a clone never shrinks below.
func volumeSize(capacity Size, floor int64) (int64, error) {
	required, limit := capacity.Required, capacity.Limit
	if required < 0 || limit < 0 {
		return 0, fmt.Errorf("%w: a size must not be negative", ErrOutOfRange)
	}
	if limit > 0 && required > limit {
		return 0, fmt.Errorf("%w: required bytes %d exceed the limit %d", ErrOutOfRange, required, limit)
	}
	size := required
	if size == 0 {
		size = floor
	}
	if size == 0 {
		size = defaultVolumeBytes
		if limit > 0 && limit < size {
			size = limit
		}
	}
	if size < floor {
		return 0, fmt.Errorf("%w: a clone of %d bytes cannot be %d bytes", ErrOutOfRange, floor, size)
	}
	size = max(roundUp(size, sizeStep), minVolumeBytes)
	if limit > 0 && size > limit {
		return 0, fmt.Errorf("%w: the smallest volume that fits is %d bytes, over the limit %d", ErrOutOfRange, size, limit)
	}
	return size, nil
}

func roundUp(value, step int64) int64 {
	return (value + step - 1) / step * step
}

// fits says whether a volume of size more bytes keeps the sum of volume sizes within the filesystem (no overcommit).
// allocated is the sum of the sizes of the volumes already on it.
func fits(filesystemBytes, allocated, size int64) bool {
	return size <= filesystemBytes-allocated
}

// availableBytes is what the filesystem has left after every volume's full size.
func availableBytes(filesystemBytes, allocated int64) int64 {
	return max(filesystemBytes-allocated, 0)
}

// snapshotRoom says whether the filesystem has the physical space a snapshot needs: at least 20% free, since shared
// blocks diverge as the volume is written after the snapshot.
func snapshotRoom(totalBytes, freeBytes int64) bool {
	return totalBytes > 0 && freeBytes*5 >= totalBytes
}

// maxSnapshotsPerVolume is the most snapshots one volume keeps.
const maxSnapshotsPerVolume = 10

// noRoom is a volume of size the filesystem of total bytes has no room for, as the sizes read in the control plane.
func noRoom(size, allocated, total int64) error {
	return fmt.Errorf("a Volume of %s %w: the Volumes on this Server already take %s of its %s", readableBytes(size),
		ErrNoRoom, readableBytes(allocated), readableBytes(total))
}

// noRoomToRewrite is a copy whose data, written again whole, the filesystem has no free blocks for.
func noRoomToRewrite(written, free, total int64) error {
	return fmt.Errorf("a copy of a Volume that holds %s %w: only %s of %s are free", readableBytes(written), ErrNoRoom,
		readableBytes(free), readableBytes(total))
}

// readableBytes is a size as the dashboard writes one: in units of 1024, with at most two decimals, "10.94 GB".
func readableBytes(bytes int64) string {
	units := []string{"B", "KB", "MB", "GB", "TB"}
	value, unit := float64(bytes), 0
	for value >= 1024 && unit < len(units)-1 {
		value /= 1024
		unit++
	}
	return strconv.FormatFloat(math.Round(value*100)/100, 'f', -1, 64) + " " + units[unit]
}
