package volumes

import (
	"context"
	"errors"
	"fmt"
)

// Grow grows the volume filesystem online (`volumes.grow`): a loop file to sizeBytes, keeping the
// reserve on the root, then `losetup -c` and `xfs_growfs`; a named device, which the customer grew, to its size with
// `xfs_growfs`. XFS never shrinks, and a size already reached grows nothing, so a second delivery of the item is safe.
func (v Volumes) Grow(ctx context.Context, sizeBytes *int64) (string, error) {
	choice, err := v.state()
	if err != nil {
		return "", err
	}
	if mounted, err := v.Mounted(ctx, choice); err != nil || !mounted {
		return "", errors.Join(errors.New("the volume filesystem is not mounted: run `fastploy-agent repair`"), err)
	}
	before, err := v.Host.Filesystem(v.Paths.Mount)
	if err != nil {
		return "", err
	}
	if choice.Device != "" {
		if sizeBytes != nil {
			return "", fmt.Errorf("the volume filesystem is on %s, which grows with the device: send no size",
				choice.Device)
		}
	} else if err := v.growLoopFile(ctx, choice, sizeBytes); err != nil {
		return "", err
	}
	if _, err := v.Host.Run(ctx, "xfs_growfs", v.Paths.Mount); err != nil {
		return "", err
	}
	after, err := v.Host.Filesystem(v.Paths.Mount)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("The volume filesystem is %s, was %s.", Gibs(after.SizeBytes), Gibs(before.SizeBytes)), nil
}

// growLoopFile extends the loop file to sizeBytes, a whole number of GiB no smaller than it is, as long as the root
// keeps its reserve, and makes the loop device take the new length.
func (v Volumes) growLoopFile(ctx context.Context, choice Choice, sizeBytes *int64) error {
	if sizeBytes == nil {
		return errors.New("the volume filesystem is on a loop file, which grows to a size: send sizeBytes")
	}
	size := *sizeBytes
	info, err := v.Host.Stat(v.Paths.LoopFile)
	if err != nil {
		return err
	}
	current := info.Size()
	switch {
	case size <= 0 || size%GiB != 0:
		return fmt.Errorf("the loop file grows by whole GiB: %d bytes is not", size)
	case size < current:
		return fmt.Errorf("the loop file is %s and XFS never shrinks: %s is smaller", Gibs(current), Gibs(size))
	case size > current:
		root, err := v.Host.Filesystem(v.Paths.Root)
		if err != nil {
			return err
		}
		reserve := Reserve(root.SizeBytes, choice.Builds)
		if room := max(root.FreeBytes-reserve, 0) / GiB * GiB; size-current > room {
			return fmt.Errorf("the loop file can grow by %s at most: root %s, %s free, reserve %s; %s is %s more",
				Gibs(room), Gibs(root.SizeBytes), Gibs(root.FreeBytes), Gibs(reserve), Gibs(size), Gibs(size-current))
		}
		if err := v.Host.Allocate(v.Paths.LoopFile, size); err != nil {
			return err
		}
	}
	device, err := v.attachLoop(ctx)
	if err != nil {
		return err
	}
	_, err = v.Host.Run(ctx, "losetup", "--set-capacity", device)
	return err
}
