package image

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
)

// Fill is how full a staged volume is: its image's size, and what the filesystem in it holds and has free.
type Fill struct {
	SizeBytes, UsedBytes, FreeBytes int64
}

// Fill is how full a volume is, and false while it is not staged.
func (s *Store) Fill(volume string) (Fill, bool, error) {
	total, free, mounted, err := stagedSpace(filepath.Join(s.config.Staging, volume))
	if err != nil || !mounted {
		return Fill{}, false, err
	}
	size, err := sizeOf(s.files.volumeImage(volume))
	return Fill{SizeBytes: size, UsedBytes: total - free, FreeBytes: free}, err == nil, err
}

// trimAbove and trimShare are how much more an image takes than its volume holds before Trim gives it back: 512 MiB,
// or a quarter of what the volume holds when that is more. A database writes most of what it freed again soon.
const (
	trimAbove = 512 * mib
	trimShare = 4
)

// Trim gives the volume filesystem what the files deleted in the staged volumes held.
func (s *Store) Trim(ctx context.Context) error {
	staged, err := s.Staged()
	if err != nil {
		return err
	}
	failed := []error{}
	for _, volume := range staged {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := s.trimVolume(ctx, volume); err != nil {
			failed = append(failed, fmt.Errorf("volume %s: %w", volume, err))
		}
	}
	return errors.Join(failed...)
}

// trimVolume holds the store meanwhile: a volume whose mount is open cannot be unstaged.
func (s *Store) trimVolume(ctx context.Context, volume string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	fill, mounted, err := s.Fill(volume)
	if err != nil || !mounted {
		return err
	}
	image := s.files.volumeImage(volume)
	before, err := allocatedOf(image)
	if err != nil || before-fill.UsedBytes < max(trimAbove, fill.UsedBytes/trimShare) {
		return err
	}
	state, err := imageAttachment(ctx, image)
	if err != nil || !state.attached {
		return err
	}
	if err := allowDiscard(state.loop.Name); err != nil {
		return err
	}
	if err := trim(filepath.Join(s.config.Staging, volume)); err != nil {
		return err
	}
	after, err := allocatedOf(image)
	s.log.Info("a volume gave back what its deleted files held", slog.String("volume", volume),
		slog.String("freed", readableBytes(max(before-after, 0))))
	return err
}
