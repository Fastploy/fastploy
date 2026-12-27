package volumes

import (
	"context"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

// Host is what the volume filesystem reads, runs and changes. SystemHost is the running Server; tests use fakes.
type Host interface {
	hostpolicy.Host
	// Filesystem is the size and free space of the filesystem holding path, as `df` counts them.
	Filesystem(path string) (Space, error)
	// Extend makes the file at path size bytes long, every block it adds allocated.
	Extend(path string, size int64) error
	// Hold makes the held file size bytes: what it gains leaves the loop file as a hole, which the root has back, and
	// what it loses is allocated in the loop file first.
	Hold(held, loopFile string, size int64) error
	// Settle makes the held file's blocks holes in the loop file and allocates every other.
	Settle(held, loopFile string) error
	// Preallocate makes path a new file of size bytes, every block allocated and synced to the disk.
	Preallocate(path string, size int64) error
	// Rename renames a file and syncs the directory, so the new name survives a crash.
	Rename(from, to string) error
	// SetImmutable sets or clears a directory's immutable attribute (chattr +i), under which nothing is created in it.
	SetImmutable(path string, immutable bool) error
	// DeviceNumber is a block device's major and minor number, "7:3", through any symbolic link.
	DeviceNumber(path string) (string, error)
	// AllocatedBytes is how much of the file the filesystem holding it has allocated.
	AllocatedBytes(path string) (int64, error)
	// DisableDiscard stops the loop device passing discards on: a trim of the volume filesystem would make holes where
	// Volumes may write (Keeper). A container's sysfs is read-only, where it does nothing, and the keeper fills the
	// holes instead.
	DisableDiscard(device string) error
	// ForgetLoop removes a detached loop device from the kernel, which otherwise keeps its number's discards off for
	// the next file attached to it: a Volume there could give nothing back. One in use again stays.
	ForgetLoop(device string) error
	// WatchMounts calls look at first, after each change to the mounted filesystems and now and then, until ctx ends.
	WatchMounts(ctx context.Context, look func()) error
}

// Space is a filesystem's size and the space free to an unprivileged user.
type Space struct {
	SizeBytes int64
	FreeBytes int64
}
