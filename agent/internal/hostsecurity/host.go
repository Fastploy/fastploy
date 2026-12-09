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
	DiskUsedPercent(path string) (int, error)
}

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
	total := stat.Blocks
	if total == 0 {
		return 0, fmt.Errorf("%s reports no blocks", path)
	}
	// Like df, space reserved for root counts as used: ordinary programs cannot write there.
	used := total - stat.Bavail
	return int(used * 100 / total), nil
}
