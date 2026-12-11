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
	// Allocate makes path a file of size bytes with every block allocated (fallocate over its whole length): it
	// creates the file, extends it, or fills holes a trim punched, so the loop file is never sparse. It never
	// shrinks a file and leaves its data as it is.
	Allocate(path string, size int64) error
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
	// DisableDiscard stops the loop device passing discards on, which would punch holes in the loop file: a trim of
	// the volume filesystem otherwise frees nearly all of its preallocation. A container's sysfs is read-only, where
	// it does nothing, and boot fills the holes instead.
	DisableDiscard(device string) error
	// WatchMounts calls look at first, after each change to the mounted filesystems and now and then, until ctx ends.
	WatchMounts(ctx context.Context, look func()) error
}

// Space is a filesystem's size and the space free to an unprivileged user.
type Space struct {
	SizeBytes int64
	FreeBytes int64
}
