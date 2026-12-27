package volumes

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

const (
	keepEvery = time.Second
	// settleEvery is how often the keeper checks the whole loop file, and a named device for having grown.
	settleEvery = time.Hour
	// holdStep is the most one pass gives back to the root: punching a larger hole would hold up the writes to every
	// Volume meanwhile.
	holdStep = 4 * GiB
	// growStep is how much the loop file grows at a time, all of it on the root's disk until the next passes give it
	// back.
	growStep = 8 * GiB
	// leftOnStop is what the volume filesystem gets beside its room when the Agent stops: nobody takes more for it
	// until the Agent runs again.
	leftOnStop = 16 * GiB
	// smallestChange keeps the held file in few extents.
	smallestChange = int64(1) << 20
	// unbackedAllowed is what a filesystem's own bookkeeping may add to or take from a file's block count.
	unbackedAllowed = 64 * smallestChange
)

// Keeper has the loop file take of the root's disk what the Volumes use and a little room beyond it, instead of its
// whole size. A file on the volume filesystem (heldName) reserves every block beyond that room, and the loop file has
// holes where that file's blocks are. Every other block is on the root's disk, so a Volume's write never finds the
// root full: a sparse loop file would answer it with an I/O error, which stops a database and can damage it. The
// keeper takes more from the root before the room runs out, and gives back what is freed.
type Keeper struct {
	Volumes Volumes
	// Grow runs xfs_growfs in the host's mount namespace.
	Grow func(ctx context.Context, name string, args ...string) ([]byte, error)
	Now  func() time.Time

	settled time.Time
	free    int64
	failure string
}

// SystemKeeper is the running Server's.
func SystemKeeper() *Keeper {
	return &Keeper{Volumes: System(), Grow: image.InHostNamespace, Now: time.Now}
}

// Run keeps the room until ctx ends, then leaves some for the time the Agent is stopped.
func (k *Keeper) Run(ctx context.Context) {
	ticker := time.NewTicker(keepEvery)
	defer ticker.Stop()
	for {
		k.report(k.Pass(ctx))
		select {
		case <-ctx.Done():
			k.report(k.leaveRoom())
			return
		case <-ticker.C:
		}
	}
}

// report logs a failure once, until a pass works or fails otherwise.
func (k *Keeper) report(err error) {
	failure := ""
	if err != nil {
		failure = err.Error()
	}
	if failure != "" && failure != k.failure {
		slog.Warn("the volume filesystem's room is not kept", "error", err)
	}
	k.failure = failure
}

// Pass looks once and takes, gives back or grows by one step. Before the volume filesystem is mounted there is nothing
// to keep.
func (k *Keeper) Pass(ctx context.Context) error {
	choice, err := k.Volumes.state()
	if errors.Is(err, ErrNotMade) {
		return nil
	}
	if err != nil {
		return err
	}
	if mounted, err := k.Volumes.mountedNumber(); err != nil || mounted == "" {
		return err
	}
	if k.Now().Sub(k.settled) >= settleEvery {
		// A root too full to settle must not keep the passes from what they can do.
		k.settled = k.Now()
		if err := k.settle(ctx, choice); err != nil {
			return err
		}
	}
	if choice.Device != "" {
		return nil
	}
	disk, err := k.look()
	if err != nil {
		return err
	}
	if held := disk.nextHeld(); held != disk.held {
		k.free -= held - disk.held
		return k.Volumes.Host.Hold(k.Volumes.heldPath(), k.Volumes.Paths.LoopFile, held)
	}
	if size := disk.nextSize(); size != disk.size {
		return k.growTo(ctx, size)
	}
	return nil
}

// settle finishes what a crash left half done: the held file's blocks are holes, every other block is on the root's
// disk, and the filesystem fills its loop file or its device.
func (k *Keeper) settle(ctx context.Context, choice Choice) error {
	if choice.Device == "" {
		if err := k.Volumes.Host.Settle(k.Volumes.heldPath(), k.Volumes.Paths.LoopFile); err != nil {
			return err
		}
	}
	return k.fill(ctx, choice)
}

// fill makes the loop device take its file's length and the filesystem its device's; both change nothing when they
// already have it.
func (k *Keeper) fill(ctx context.Context, choice Choice) error {
	if choice.Device == "" {
		device, err := k.Volumes.attachLoop(ctx)
		if err != nil {
			return err
		}
		if _, err := k.Volumes.Host.Run(ctx, "losetup", "--set-capacity", device); err != nil {
			return err
		}
	}
	_, err := k.Grow(ctx, "xfs_growfs", "-d", k.Volumes.Paths.Mount)
	return err
}

func (k *Keeper) growTo(ctx context.Context, size int64) error {
	if err := k.Volumes.Host.Extend(k.Volumes.Paths.LoopFile, size); err != nil {
		return fmt.Errorf("grow the loop file to %s: %w", Gibs(size), err)
	}
	slog.Info("the volume filesystem grows with its Server's disk", "size", Gibs(size))
	return k.fill(ctx, Choice{})
}

func (k *Keeper) leaveRoom() error {
	if mounted, err := k.Volumes.mountedNumber(); err != nil || mounted == "" {
		return err
	}
	disk, err := k.look()
	if err != nil || disk.held == 0 {
		return err
	}
	return k.Volumes.Host.Hold(k.Volumes.heldPath(), k.Volumes.Paths.LoopFile, disk.release(leftOnStop, disk.reserve))
}

// disk is what a pass decides on.
type disk struct {
	// size and allocated are the loop file's: its length, and what of it the root's disk holds.
	size, allocated int64
	// free is the volume filesystem's, fell how much less that is than a pass ago.
	free, fell int64
	held       int64
	rootFree   int64
	reserve    int64
}

func (k *Keeper) look() (disk, error) {
	info, err := k.Volumes.Host.Stat(k.Volumes.Paths.LoopFile)
	if err != nil {
		return disk{}, err
	}
	allocated, err := k.Volumes.Host.AllocatedBytes(k.Volumes.Paths.LoopFile)
	if err != nil {
		return disk{}, err
	}
	held, err := k.Volumes.HeldBytes()
	if err != nil {
		return disk{}, err
	}
	mounted, err := k.Volumes.Host.Filesystem(k.Volumes.Paths.Mount)
	if err != nil {
		return disk{}, err
	}
	rootFree, reserve, err := k.Volumes.RootSpace()
	if err != nil {
		return disk{}, err
	}
	fell := max(k.free-mounted.FreeBytes, 0)
	k.free = mounted.FreeBytes
	return disk{size: info.Size(), allocated: allocated, free: mounted.FreeBytes, fell: fell, held: held,
		rootFree: rootFree, reserve: reserve}, nil
}

// low is the room under which the volume filesystem takes more: 1/32 of its size, from 2 to 8 GiB.
func (d disk) low() int64 { return min(max(d.size/32, 2*GiB), 8*GiB) }

// nextHeld is the held file's next size: smaller when the room is low or falls so fast that it could run out within
// two passes, larger when there is more room than three times the low mark. What was promised to Volumes comes before
// the root's reserve, so they may take the first half of it.
func (d disk) nextHeld() int64 {
	low := d.low()
	switch room := 2*low + 4*d.fell; {
	case d.free < low+2*d.fell:
		return d.release(room-d.free, d.reserve/2)
	case d.free > low+room:
		return d.held + min(d.free-room, holdStep)/smallestChange*smallestChange
	}
	return d.held
}

// release is the held file's size once it gave up to wanted bytes, with keep left free on the root.
func (d disk) release(wanted, keep int64) int64 {
	given := min(wanted, d.held, max(d.rootFree-keep, 0))
	if given < smallestChange {
		return d.held
	}
	return d.held - given/smallestChange*smallestChange
}

// nextSize is the loop file's next size: all the root could hold beside its reserve, which grows when the customer
// grows the disk. XFS never shrinks, so it is never less than now.
func (d disk) nextSize() int64 {
	if d.allocated+d.rootFree-d.reserve < d.size+growStep {
		return d.size
	}
	return d.size + growStep
}
