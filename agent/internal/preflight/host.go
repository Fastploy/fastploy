package preflight

import (
	"context"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// Host is what the checks read and run. SystemHost is the running Server; tests use fakes.
type Host interface {
	Facts(ctx context.Context) (v1.Facts, error)
	// Run executes a program and returns its standard output.
	Run(ctx context.Context, name string, args ...string) ([]byte, error)
	Exists(path string) bool
	// DeviceNumber is the block device's major and minor number, "8:16", through any symbolic link.
	DeviceNumber(path string) (string, error)
	ReadFile(path string) ([]byte, error)
	// Filesystem is the filesystem holding path.
	Filesystem(path string) (Filesystem, error)
	// FsyncRoot measures fsync in a directory on the filesystem holding location.
	FsyncRoot(ctx context.Context, location string) (Latency, error)
	// FsyncVolume measures fsync inside a 1 GiB volume image through both loop layers, built beside location.
	FsyncVolume(ctx context.Context, location string) (Latency, error)
}

// Filesystem is a filesystem's type ("ext4", "xfs", "btrfs", …), its size and the space free to an unprivileged
// user, as `df` counts it.
type Filesystem struct {
	Type      string
	SizeBytes int64
	FreeBytes int64
}

// Latency is the distribution of a measurement's fdatasync calls.
type Latency struct {
	P50 time.Duration
	P99 time.Duration
}
