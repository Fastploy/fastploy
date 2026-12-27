package volumes

import (
	"cmp"
	"errors"
	"fmt"
	"os"
	"slices"

	"golang.org/x/sys/unix"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

func (systemHost) Extend(path string, size int64) error {
	file, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	info, err := file.Stat()
	if err == nil && info.Size() < size {
		err = unix.Fallocate(int(file.Fd()), 0, info.Size(), size-info.Size())
	}
	if err == nil {
		err = file.Sync()
	}
	return errors.Join(err, file.Close())
}

func (systemHost) Hold(held, loopFile string, size int64) error {
	return withHeld(held, loopFile, func(holder, loop *os.File) error {
		info, err := holder.Stat()
		if err != nil {
			return err
		}
		if size > info.Size() {
			return hold(holder, loop, info.Size(), size)
		}
		return release(holder, loop, size)
	})
}

// hold reserves the blocks first and has that on the disk before it takes them from the loop file: a crash in between
// must not find a deleted Volume's blocks, whose deletion the disk forgot, as zeros.
func hold(holder, loop *os.File, from, size int64) error {
	if err := unix.Fallocate(int(holder.Fd()), 0, from, size-from); err != nil {
		return fmt.Errorf("reserve %s of the volume filesystem: %w", Gibs(size-from), err)
	}
	if err := holder.Sync(); err != nil {
		return err
	}
	return punchHeld(holder, loop, from)
}

func punchHeld(holder, loop *os.File, from int64) error {
	extents, err := image.Reserved(holder)
	if err != nil {
		return err
	}
	for _, extent := range extents {
		if extent.Offset+extent.Length <= from {
			continue
		}
		if err := image.Punch(loop, extent.Physical, extent.Length); err != nil {
			return err
		}
	}
	return nil
}

// release has the root's disk hold the blocks before any Volume may write to them.
func release(holder, loop *os.File, size int64) error {
	extents, err := image.Reserved(holder)
	if err != nil {
		return err
	}
	for _, extent := range extents {
		skipped := max(size-extent.Offset, 0)
		if skipped >= extent.Length {
			continue
		}
		if err := back(loop, extent.Physical+skipped, extent.Length-skipped); err != nil {
			return err
		}
	}
	return errors.Join(loop.Sync(), holder.Truncate(size), holder.Sync())
}

func back(loop *os.File, offset, length int64) error {
	if err := unix.Fallocate(int(loop.Fd()), unix.FALLOC_FL_KEEP_SIZE, offset, length); err != nil {
		return fmt.Errorf("take %s for the volume filesystem: %w", Gibs(length), err)
	}
	return nil
}

func (systemHost) Settle(held, loopFile string) error {
	return withHeld(held, loopFile, func(holder, loop *os.File) error {
		if err := punchHeld(holder, loop, 0); err != nil {
			return err
		}
		extents, err := image.Reserved(holder)
		if err != nil {
			return err
		}
		info, err := loop.Stat()
		if err != nil {
			return err
		}
		slices.SortFunc(extents, func(a, b image.Extent) int { return cmp.Compare(a.Physical, b.Physical) })
		next := int64(0)
		for _, extent := range append(extents, image.Extent{Physical: info.Size()}) {
			if extent.Physical > next {
				if err := back(loop, next, extent.Physical-next); err != nil {
					return err
				}
			}
			next = extent.Physical + extent.Length
		}
		return loop.Sync()
	})
}

// withHeld opens the held file, made empty when there is none, and the loop file.
func withHeld(held, loopFile string, change func(holder, loop *os.File) error) error {
	loop, err := os.OpenFile(loopFile, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	holder, err := os.OpenFile(held, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return errors.Join(err, loop.Close())
	}
	return errors.Join(change(holder, loop), holder.Close(), loop.Close())
}
