package hostsecurity

import (
	"bytes"
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Host is the part of the operating system the report reads. Tests replace it with fixtures.
type Host interface {
	ReadFile(path string) ([]byte, error)
	Stat(path string) (fs.FileInfo, error)
	Glob(pattern string) ([]string, error)
	// Run executes a program with a C locale and returns its standard output.
	Run(ctx context.Context, name string, args ...string) ([]byte, error)
	// DiskUsedPercent is how full path's filesystem is, leaving out the volume filesystem's loop file.
	DiskUsedPercent(path string) (int, error)
}

// VolumeLoopFile is the file the volume filesystem lives in when no device was named (volumes.SystemPaths().LoopFile).
// Install preallocates it whole, so on the root it counts as used from the start; how full the Volumes are is not how
// full the system disk is.
const VolumeLoopFile = "/var/lib/fastploy/volumes.img"

// commandTimeout bounds each program the report runs; a package simulation on a slow disk takes seconds.
const commandTimeout = 90 * time.Second

type systemHost struct{}

// SystemHost reads the real operating system.
func SystemHost() Host { return systemHost{} }

func (systemHost) ReadFile(path string) ([]byte, error) { return os.ReadFile(path) }

func (systemHost) Stat(path string) (fs.FileInfo, error) { return os.Stat(path) }

func (systemHost) Glob(pattern string) ([]string, error) { return filepath.Glob(pattern) }

func (systemHost) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	command := exec.CommandContext(ctx, name, args...)
	command.Env = append(os.Environ(), "LANG=C", "LC_ALL=C", "DEBIAN_FRONTEND=noninteractive")
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		message := strings.TrimSpace(stderr.String())
		if len(message) > 300 {
			message = message[:300]
		}
		return output, fmt.Errorf("%s: %w: %s", name, err, message)
	}
	return output, nil
}

func (systemHost) DiskUsedPercent(path string) (int, error) {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(path, &stat); err != nil {
		return 0, err
	}
	if stat.Blocks == 0 {
		return 0, fmt.Errorf("%s reports no blocks", path)
	}
	var loop uint64
	var file, dir syscall.Stat_t
	if syscall.Stat(VolumeLoopFile, &file) == nil && syscall.Stat(path, &dir) == nil && file.Dev == dir.Dev &&
		stat.Bsize > 0 {
		loop = uint64(file.Blocks) * 512 / uint64(stat.Bsize)
	}
	return usedPercent(stat.Blocks, stat.Bavail, loop), nil
}

// usedPercent is how full a filesystem of total blocks with available free is, like df: space reserved for root
// counts as used, as ordinary programs cannot write there. The loop file's blocks count as neither used nor size.
func usedPercent(total, available, loop uint64) int {
	used := total - min(available, total)
	loop = min(loop, used)
	if total-loop == 0 {
		return 0
	}
	return int((used - loop) * 100 / (total - loop))
}
