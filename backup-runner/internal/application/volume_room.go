// SPDX-License-Identifier: Apache-2.0

package application

import (
	"context"
	"fmt"
	"io/fs"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
)

const (
	// fullBytes is the free space below which a database's Volume counts as full. A database stops before the last
	// byte is taken, such as PostgreSQL when a 16 MiB WAL segment no longer fits.
	fullBytes      = 32 << 20
	roomCheckEvery = 100 * time.Millisecond
)

// volumeRoom is what a Volume's filesystem holds and what of it is free.
type volumeRoom struct {
	capacity int64
	free     int64
}

func roomOf(path string) (volumeRoom, error) {
	var filesystem syscall.Statfs_t
	if err := syscall.Statfs(path, &filesystem); err != nil {
		return volumeRoom{}, fmt.Errorf("read the Volume's room: %w", err)
	}
	block := int64(filesystem.Bsize)
	return volumeRoom{capacity: int64(filesystem.Blocks) * block, free: int64(filesystem.Bavail) * block}, nil
}

// roomFor is roomOf, with what XFS reserved ahead of the files as free when less than wanted is free without it. XFS
// reserves up to as much again after a file that grows, such as MySQL's binary log, and gives it back before a write
// fails for lack of room.
func roomFor(path string, wanted int64) (volumeRoom, error) {
	room, err := roomOf(path)
	if err == nil && room.free < wanted {
		room.free += reservedAhead(path)
	}
	return room, err
}

// reservedAhead is what the files under path take beyond their length. It leaves out what the runner may not read.
func reservedAhead(path string) int64 {
	var reserved int64
	_ = filepath.WalkDir(path, func(_ string, entry fs.DirEntry, err error) error {
		if err != nil || !entry.Type().IsRegular() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return nil
		}
		if status, ok := info.Sys().(*syscall.Stat_t); ok {
			// A file's last block counts whole.
			reserved += max(status.Blocks*512-info.Size()-int64(status.Blksize), 0)
		}
		return nil
	})
	return reserved
}

// floor is the free space a restore leaves in a running database's Volume, so the database stays up when the load is
// stopped there.
func (r volumeRoom) floor() int64 {
	return min(max(r.capacity/20, 64<<20), 1<<30)
}

// roomGuard stops what fills the Volume at path once less than stopBelow is free.
type roomGuard struct {
	path      string
	stopBelow atomic.Int64
}

func guardOf(path string, stopBelow int64) *roomGuard {
	guard := &roomGuard{path: path}
	guard.stopBelow.Store(stopBelow)
	return guard
}

// whileRoom runs restore, which fills the guard's Volume through a database, and stops it once the Volume is full. A
// full database may wait for room forever, or crash, which its tool reports as a lost connection, so the Volume says
// what neither does.
func whileRoom(ctx context.Context, guard *roomGuard, restore func(context.Context) error) error {
	ctx, stop := context.WithCancelCause(ctx)
	defer stop(nil)
	go func() {
		ticker := time.NewTicker(roomCheckEvery)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				least := guard.stopBelow.Load()
				if room, err := roomFor(guard.path, least); err == nil && room.free < least {
					stop(diskfull.ErrFull)
					return
				}
			}
		}
	}()
	err := restore(ctx)
	if err == nil {
		return nil
	}
	if room, roomErr := roomFor(guard.path, fullBytes); diskfull.Is(context.Cause(ctx)) || (roomErr == nil && room.free < fullBytes) {
		return fmt.Errorf("%w: %w", diskfull.ErrFull, err)
	}
	return err
}
