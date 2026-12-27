package image

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/unix"
)

// stagedSpace is the size and the free space of the XFS mounted at path, and false when none is.
func stagedSpace(path string) (total, free int64, mounted bool, err error) {
	var stat unix.Statfs_t
	if err := unix.Statfs(path, &stat); errors.Is(err, unix.ENOENT) {
		return 0, 0, false, nil
	} else if err != nil {
		return 0, 0, false, &os.PathError{Op: "statfs", Path: path, Err: err}
	}
	return int64(stat.Blocks) * stat.Bsize, int64(stat.Bavail) * stat.Bsize, stat.Type == unix.XFS_SUPER_MAGIC, nil
}

// discardAtOnce is how much one discard may cover: a whole number of any device's blocks, which the kernel asks for.
const discardAtOnce = 1 << 30

// allowDiscard lets the loop device pass discards on. The kernel keeps the setting with the device's number, and the
// volume filesystem's own device has discards turned off, so a number it once had would refuse a trim. Where sysfs is
// read-only, as in a container, nothing turned them off either.
func allowDiscard(device string) error {
	path := filepath.Join("/sys/block", filepath.Base(device), "queue", "discard_max_bytes")
	err := os.WriteFile(path, fmt.Appendln(nil, discardAtOnce), 0o644)
	if errors.Is(err, unix.EROFS) {
		return nil
	}
	return err
}

// ioctlTrim is FITRIM of linux/fs.h.
const ioctlTrim = 0xC0185879

// trim discards what the filesystem mounted at path has free, in pieces of a MiB or more: a hole for every freed
// block would leave the image in fragments.
func trim(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}
	defer directory.Close()
	request := struct{ start, length, smallest uint64 }{0, math.MaxUint64, uint64(mib)}
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, directory.Fd(), ioctlTrim,
		uintptr(unsafe.Pointer(&request))); errno != 0 {
		return fmt.Errorf("FITRIM %s: %w", path, errno)
	}
	return nil
}
