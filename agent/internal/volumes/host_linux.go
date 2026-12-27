package volumes

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

type systemHost struct{ hostpolicy.Host }

// SystemHost is the running Server.
func SystemHost() Host { return systemHost{hostpolicy.SystemHost()} }

func (systemHost) Filesystem(path string) (Space, error) {
	var stat unix.Statfs_t
	if err := unix.Statfs(path, &stat); err != nil {
		return Space{}, err
	}
	return Space{SizeBytes: int64(stat.Blocks) * stat.Bsize, FreeBytes: int64(stat.Bavail) * stat.Bsize}, nil
}

func (systemHost) Preallocate(path string, size int64) error {
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	err = unix.Fallocate(int(file.Fd()), 0, 0, size)
	if err == nil {
		err = file.Sync()
	}
	return errors.Join(err, file.Close())
}

func (systemHost) Rename(from, to string) error {
	if err := os.Rename(from, to); err != nil {
		return err
	}
	directory, err := os.Open(filepath.Dir(to))
	if err != nil {
		return err
	}
	return errors.Join(directory.Sync(), directory.Close())
}

// immutableFlag is FS_IMMUTABLE_FL of linux/fs.h, which golang.org/x/sys does not name.
const immutableFlag = 0x00000010

func (systemHost) SetImmutable(path string, immutable bool) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}
	defer directory.Close()
	descriptor := int(directory.Fd())
	flags, err := unix.IoctlGetInt(descriptor, unix.FS_IOC_GETFLAGS)
	if err != nil {
		return fmt.Errorf("the attributes of %s: %w", path, err)
	}
	if immutable {
		flags |= immutableFlag
	} else {
		flags &^= immutableFlag
	}
	if err := unix.IoctlSetPointerInt(descriptor, unix.FS_IOC_SETFLAGS, flags); err != nil {
		return fmt.Errorf("make %s immutable (%t): %w", path, immutable, err)
	}
	return nil
}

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

func (systemHost) DisableDiscard(device string) error {
	path := "/sys/block/" + filepath.Base(device) + "/queue/discard_max_bytes"
	err := os.WriteFile(path, []byte("0\n"), 0o644)
	if errors.Is(err, unix.EROFS) {
		return nil
	}
	return err
}

func (systemHost) ForgetLoop(device string) error {
	number, err := strconv.Atoi(strings.TrimPrefix(filepath.Base(device), "loop"))
	if err != nil {
		return fmt.Errorf("%s is no loop device", device)
	}
	control, err := os.OpenFile("/dev/loop-control", os.O_RDWR, 0)
	if err != nil {
		return err
	}
	defer control.Close()
	err = unix.IoctlSetInt(int(control.Fd()), unix.LOOP_CTL_REMOVE, number)
	if errors.Is(err, unix.EBUSY) || errors.Is(err, unix.ENODEV) {
		return nil
	}
	return err
}

func (systemHost) AllocatedBytes(path string) (int64, error) {
	var stat unix.Stat_t
	if err := unix.Stat(path, &stat); err != nil {
		return 0, err
	}
	return stat.Blocks * 512, nil
}
