// SPDX-License-Identifier: Apache-2.0

package application

import (
	"context"
	"fmt"
	"syscall"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
)

const (
	// roomFloorBytes is the free space below which a throwaway database's Volume counts as full. A database stops
	// before the last byte is taken, such as PostgreSQL when a 16 MiB WAL segment no longer fits.
	roomFloorBytes = 32 << 20
	roomCheckEvery = time.Second
)

// whileRoom runs restore, which fills the Volume at path through the throwaway database, and stops it once the Volume
// is full. A full database may wait for room forever, or crash, which its tool reports as a lost connection, so the
// Volume says what neither does.
func whileRoom(ctx context.Context, path string, restore func(context.Context) error) error {
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	go func() {
		ticker := time.NewTicker(roomCheckEvery)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if isFull(path) {
					stop()
					return
				}
			}
		}
	}()
	err := restore(ctx)
	if err != nil && isFull(path) {
		return fmt.Errorf("%w: %w", diskfull.ErrFull, err)
	}
	return err
}

func isFull(path string) bool {
	var filesystem syscall.Statfs_t
	if err := syscall.Statfs(path, &filesystem); err != nil {
		return false
	}
	return filesystem.Bavail*uint64(filesystem.Bsize) < roomFloorBytes
}
