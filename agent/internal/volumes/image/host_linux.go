package image

import (
	"fmt"
	"os"
	"sync"

	"golang.org/x/sys/unix"
)

// FIFREEZE and FITHAW are _IOWR('X', 119, int) and _IOWR('X', 120, int) from linux/fs.h; x/sys does not name them.
const (
	ioctlFreeze = 0xC0045877
	ioctlThaw   = 0xC0045878
)

func identityOf(path string) (fileIdentity, error) {
	var stat unix.Stat_t
	if err := unix.Stat(path, &stat); err != nil {
		return fileIdentity{}, &os.PathError{Op: "stat", Path: path, Err: err}
	}
	return fileIdentity{
		device: fmt.Sprintf("%d:%d", unix.Major(stat.Dev), unix.Minor(stat.Dev)),
		inode:  stat.Ino,
	}, nil
}

// reflink makes target a copy of source that shares every block with it (FICLONE): constant time in the data, linear
// in the source's extent count. target must not exist. The copy is not yet durable; see syncFile.
func reflink(source, target string) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if err := unix.IoctlFileClone(int(out.Fd()), int(in.Fd())); err != nil {
		out.Close()
		os.Remove(target)
		return fmt.Errorf("FICLONE %s to %s: %w", source, target, err)
	}
	return out.Close()
}

func syncFile(path string) error {
	file, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	return file.Sync()
}

// syncFilesystem writes a filesystem's dirty data out (syncfs) while writers carry on, so the FIFREEZE that follows
// has little left to flush while it blocks them.
func syncFilesystem(mountPoint string) error {
	directory, err := os.Open(mountPoint)
	if err != nil {
		return err
	}
	defer directory.Close()
	if err := unix.Syncfs(int(directory.Fd())); err != nil {
		return fmt.Errorf("syncfs %s: %w", mountPoint, err)
	}
	return nil
}

// freeze freezes the filesystem mounted at mountPoint (FIFREEZE): it blocks new writes, flushes, then keeps every write
// blocked until the
// returned thaw runs. thaw may be called more than once and from any goroutine; only the first call thaws.
func freeze(mountPoint string) (thaw func() error, err error) {
	directory, err := os.Open(mountPoint)
	if err != nil {
		return nil, err
	}
	if err := unix.IoctlSetInt(int(directory.Fd()), ioctlFreeze, 0); err != nil {
		directory.Close()
		return nil, fmt.Errorf("FIFREEZE %s: %w", mountPoint, err)
	}
	var once sync.Once
	var thawErr error
	return func() error {
		once.Do(func() {
			if err := unix.IoctlSetInt(int(directory.Fd()), ioctlThaw, 0); err != nil {
				thawErr = fmt.Errorf("FITHAW %s: %w", mountPoint, err)
			}
			directory.Close()
		})
		return thawErr
	}, nil
}

// thawIfFrozen thaws a filesystem a crashed Agent may have left frozen. FITHAW on a filesystem that is not frozen
// fails with EINVAL, which is the common case and not an error.
func thawIfFrozen(mountPoint string) error {
	directory, err := os.Open(mountPoint)
	if err != nil {
		return err
	}
	defer directory.Close()
	if err := unix.IoctlSetInt(int(directory.Fd()), ioctlThaw, 0); err != nil && err != unix.EINVAL {
		return fmt.Errorf("FITHAW %s: %w", mountPoint, err)
	}
	return nil
}

// filesystemSpace is the size of the filesystem holding path and the bytes still free on it.
func filesystemSpace(path string) (totalBytes, freeBytes int64, err error) {
	var stat unix.Statfs_t
	if err := unix.Statfs(path, &stat); err != nil {
		return 0, 0, &os.PathError{Op: "statfs", Path: path, Err: err}
	}
	return int64(stat.Blocks) * stat.Bsize, int64(stat.Bavail) * stat.Bsize, nil
}

// allocatedOf is the bytes a file takes on its filesystem: its blocks, not its length.
func allocatedOf(path string) (int64, error) {
	var stat unix.Stat_t
	if err := unix.Stat(path, &stat); err != nil {
		return 0, &os.PathError{Op: "stat", Path: path, Err: err}
	}
	return stat.Blocks * 512, nil
}

func ownerOf(path string) (uid, gid int, err error) {
	var stat unix.Stat_t
	if err := unix.Stat(path, &stat); err != nil {
		return 0, 0, &os.PathError{Op: "stat", Path: path, Err: err}
	}
	return int(stat.Uid), int(stat.Gid), nil
}
