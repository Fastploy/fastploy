package preflight

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"github.com/fastploy/fastploy/agent/internal/facts"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// commandTimeout bounds each program a check runs; loading a module or formatting a small image takes seconds.
const commandTimeout = 2 * time.Minute

// filesystemTypes names the statfs magic numbers a Server's root may have.
var filesystemTypes = map[int64]string{
	unix.EXT4_SUPER_MAGIC:      "ext4",
	unix.XFS_SUPER_MAGIC:       "xfs",
	unix.BTRFS_SUPER_MAGIC:     "btrfs",
	unix.TMPFS_MAGIC:           "tmpfs",
	unix.CGROUP2_SUPER_MAGIC:   "cgroup2",
	unix.OVERLAYFS_SUPER_MAGIC: "overlay",
	0x2fc12fc1:                 "zfs",
	unix.NFS_SUPER_MAGIC:       "nfs",
	unix.F2FS_SUPER_MAGIC:      "f2fs",
}

type systemHost struct{}

// SystemHost is the running Server.
func SystemHost() Host { return systemHost{} }

func (systemHost) Facts(ctx context.Context) (v1.Facts, error) {
	return facts.Collect(ctx, facts.SystemHost())
}

func (systemHost) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, commandTimeout)
	defer cancel()
	command := exec.CommandContext(ctx, name, args...)
	command.Env = append(os.Environ(), "LC_ALL=C")
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		return output, fmt.Errorf("%s: %w: %s", name, err, strings.TrimSpace(stderr.String()))
	}
	return output, nil
}

func (systemHost) Exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func (systemHost) ReadFile(path string) ([]byte, error) { return os.ReadFile(path) }

func (systemHost) DeviceNumber(path string) (string, error) {
	var stat unix.Stat_t
	if err := unix.Stat(path, &stat); err != nil {
		return "", err
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFBLK {
		return "", fmt.Errorf("%s is not a block device", path)
	}
	return fmt.Sprintf("%d:%d", unix.Major(stat.Rdev), unix.Minor(stat.Rdev)), nil
}

func (systemHost) Filesystem(path string) (Filesystem, error) {
	var stat unix.Statfs_t
	if err := unix.Statfs(path, &stat); err != nil {
		return Filesystem{}, err
	}
	name, ok := filesystemTypes[int64(stat.Type)]
	if !ok {
		name = fmt.Sprintf("0x%x", stat.Type)
	}
	return Filesystem{Type: name, SizeBytes: int64(stat.Blocks) * stat.Bsize, FreeBytes: int64(stat.Bavail) * stat.Bsize}, nil
}

func (h systemHost) FsyncRoot(ctx context.Context, location string) (Latency, error) {
	if err := h.removeLeftovers(ctx, location); err != nil {
		return Latency{}, fmt.Errorf("an earlier measurement's leftovers: %w", err)
	}
	directory, err := os.MkdirTemp(location, fmt.Sprintf("%s%d-", leftoverPrefix, os.Getpid()))
	if err != nil {
		return Latency{}, err
	}
	defer os.RemoveAll(directory)
	return measure(directory)
}

// FsyncVolume builds the volume filesystem's two layers in miniature beside location, as install step 6 and the volume
// images will: an XFS filesystem on a direct-I/O loop device over a file on the root, and inside
// it a 1 GiB volume image with its own XFS on a second loop device. It measures inside, then takes both apart.
func (h systemHost) FsyncVolume(ctx context.Context, location string) (latency Latency, err error) {
	for _, tool := range []string{"mkfs.xfs", "losetup", "mount", "umount"} {
		if _, err := exec.LookPath(tool); err != nil {
			return Latency{}, fmt.Errorf("%s is not installed", tool)
		}
	}
	if err := h.removeLeftovers(ctx, location); err != nil {
		return Latency{}, fmt.Errorf("an earlier measurement's leftovers: %w", err)
	}
	directory, err := os.MkdirTemp(location, fmt.Sprintf("%svolume-%d-", leftoverPrefix, os.Getpid()))
	if err != nil {
		return Latency{}, err
	}
	var undo []func() error
	defer func() {
		for i := len(undo) - 1; i >= 0; i-- {
			err = errors.Join(err, undo[i]())
		}
		err = errors.Join(err, os.RemoveAll(directory))
	}()
	inner := directory
	// The outer layer holds the image and XFS's own space; the image is a volume of the smallest size the plan names.
	for _, layer := range []struct {
		name string
		size int64
	}{{"outer", 2 * gib}, {"volume", gib}} {
		mounted, detach, err := h.mountLayer(ctx, inner, layer.name, layer.size)
		undo = append(undo, detach...)
		if err != nil {
			return Latency{}, err
		}
		inner = mounted
	}
	return measure(inner)
}

// mountLayer makes an image of size in directory, attaches it with direct I/O and 4,096-byte sectors, formats it as
// install step 6 formats the volume filesystem (package volumes) and mounts it. It returns the mount and what undoes each part done.
func (h systemHost) mountLayer(ctx context.Context, directory, name string, size int64) (string, []func() error, error) {
	image := filepath.Join(directory, name+".img")
	if err := preallocate(image, size); err != nil {
		return "", nil, err
	}
	output, err := h.Run(ctx, "losetup", "--find", "--show", "--direct-io=on", "--sector-size",
		fmt.Sprint(volumes.LoopSectorBytes), image)
	if err != nil {
		return "", nil, err
	}
	device := strings.TrimSpace(string(output))
	undo := []func() error{func() error { return detachLoop(context.Background(), h.Run, device) }}
	if _, err := h.Run(ctx, "mkfs.xfs", "-q", "-f", "-K", "-m", "crc=1,reflink=1", device); err != nil {
		return "", undo, err
	}
	mountpoint := filepath.Join(directory, name)
	if err := os.Mkdir(mountpoint, 0o700); err != nil {
		return "", undo, err
	}
	if _, err := h.Run(ctx, "mount", "-o", "noatime", device, mountpoint); err != nil {
		return "", undo, err
	}
	undo = append(undo, func() error { _, err := h.Run(context.Background(), "umount", mountpoint); return err })
	return mountpoint, undo, nil
}

// removeLeftovers takes apart what a measurement killed midway left beside location: its mounts, its loop devices
// and its directory, unless the process that made them still runs.
func (h systemHost) removeLeftovers(ctx context.Context, location string) error {
	directories, err := filepath.Glob(filepath.Join(location, leftoverPrefix+"*"))
	if err != nil || len(directories) == 0 {
		return err
	}
	mounts, err := mountPoints()
	if err != nil {
		return err
	}
	alive := func(pid int) bool {
		err := unix.Kill(pid, 0)
		return err == nil || errors.Is(err, unix.EPERM)
	}
	plan := planLeftovers(directories, mounts, nil, alive)
	var failures []error
	for _, mount := range plan.unmount {
		_, err := h.Run(ctx, "umount", mount)
		failures = append(failures, err)
	}
	// Read after unmounting: a loop device mount set up to clear itself is gone by now.
	loops, err := h.loopDevices(ctx)
	if err != nil {
		return errors.Join(append(failures, err)...)
	}
	plan = planLeftovers(directories, nil, loops, alive)
	for _, device := range plan.detach {
		failures = append(failures, detachLoop(ctx, h.Run, device))
	}
	for _, directory := range plan.remove {
		failures = append(failures, os.RemoveAll(directory))
	}
	return errors.Join(failures...)
}

// mountPoints are this mount namespace's mount points, from /proc/self/mountinfo.
func mountPoints() ([]string, error) {
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return nil, err
	}
	points := []string{}
	for line := range strings.SplitSeq(string(data), "\n") {
		if fields := strings.Fields(line); len(fields) > 4 {
			points = append(points, fields[4])
		}
	}
	return points, nil
}

// loopDevices are the kernel's loop devices by their backing files.
func (h systemHost) loopDevices(ctx context.Context) (map[string]string, error) {
	output, err := h.Run(ctx, "losetup", "--list", "--json", "--output", "NAME,BACK-FILE")
	if err != nil {
		return nil, err
	}
	var list struct {
		Loops []struct {
			Name     string `json:"name"`
			BackFile string `json:"back-file"`
		} `json:"loopdevices"`
	}
	if len(bytes.TrimSpace(output)) > 0 {
		if err := json.Unmarshal(output, &list); err != nil {
			return nil, fmt.Errorf("losetup: %w", err)
		}
	}
	loops := map[string]string{}
	for _, loop := range list.Loops {
		loops[loop.Name] = strings.TrimSuffix(loop.BackFile, " (deleted)")
	}
	return loops, nil
}

func preallocate(path string, size int64) error {
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	return unix.Fallocate(int(file.Fd()), 0, 0, size)
}

// measure writes 2,300 bytes into a preallocated file and times the fdatasync after each write, 1,000 times, as fio
// does with --fdatasync=1, whose file is laid out with fallocate first too.
func measure(directory string) (Latency, error) {
	file, err := os.CreateTemp(directory, "fsync-")
	if err != nil {
		return Latency{}, err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	descriptor := int(file.Fd())
	if err := unix.Fallocate(descriptor, 0, 0, fsyncWriteBytes*fsyncWrites); err != nil {
		return Latency{}, fmt.Errorf("preallocate the measurement's file: %w", err)
	}
	block := bytes.Repeat([]byte{0x5a}, fsyncWriteBytes)
	durations := make([]time.Duration, 0, fsyncWrites)
	for range fsyncWrites {
		if _, err := file.Write(block); err != nil {
			return Latency{}, err
		}
		start := time.Now()
		if err := unix.Fdatasync(descriptor); err != nil {
			return Latency{}, err
		}
		durations = append(durations, time.Since(start))
	}
	return latencyOf(durations), nil
}
