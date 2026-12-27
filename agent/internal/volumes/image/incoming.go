package image

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// roundUnderWay is an Incoming's round while one is written: the image is then between two states, and only a first
// round, which starts from an empty image, may follow.
const roundUnderWay = -1

// Received is the image a copy from another Server is written into. Its volume cannot be mounted until Finish.
type Received struct {
	store        *Store
	volume, copy string
	file         *os.File
}

// Receive makes the volume a copy is written into, at least sizeBytes large and empty: a copy that starts again starts
// from nothing. Asked for the last round of a copy (again false), it opens the one that copy left.
func (s *Store) Receive(volume, copy string, sizeBytes int64, fresh bool) (*Received, error) {
	if err := validName(volume); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	record, found, err := readRecord[Volume](s.files.volumeRecord(volume))
	if err != nil {
		return nil, err
	}
	if found && (record.Incoming == nil || record.Incoming.Copy != copy) {
		return nil, fmt.Errorf("volume %s %w", volume, ErrExists)
	}
	switch {
	case !found && !fresh:
		return nil, fmt.Errorf("the volume %s this copy ends in %w", volume, ErrNotFound)
	case !found:
		err = s.makeReceived(volume, copy, sizeBytes)
	case fresh:
		err = s.emptyReceived(record)
	}
	if err != nil {
		return nil, err
	}
	file, err := os.OpenFile(s.files.volumeImage(volume), os.O_RDWR, 0)
	if err != nil {
		return nil, err
	}
	return &Received{store: s, volume: volume, copy: copy, file: file}, nil
}

func (s *Store) makeReceived(volume, copy string, sizeBytes int64) error {
	size, err := volumeSize(Size{Required: sizeBytes}, 0)
	if err != nil {
		return err
	}
	image := s.files.volumeImage(volume)
	unrecorded, err := sizeOf(image)
	if err != nil {
		return err
	}
	if err := s.reserve(size, unrecorded); err != nil {
		return err
	}
	record := Volume{Name: volume, SizeBytes: size, Created: time.Now().UTC(), Incoming: &Incoming{Copy: copy}}
	return s.writeImage(image, func(temporary string) error {
		return errors.Join(os.Truncate(temporary, size), syncFile(temporary))
	}, func() error { return writeRecord(s.files.volumeRecord(volume), record) })
}

func (s *Store) emptyReceived(record Volume) error {
	image := s.files.volumeImage(record.Name)
	if err := errors.Join(os.Truncate(image, 0), os.Truncate(image, record.SizeBytes), syncFile(image)); err != nil {
		return err
	}
	record.Incoming.Round = 0
	return writeRecord(s.files.volumeRecord(record.Name), record)
}

// Begin starts a round that brings the image from the state of round from to a volume of size bytes.
func (r *Received) Begin(from int, size int64) error {
	if _, err := r.store.GrowVolume(r.volume, size); err != nil {
		return err
	}
	return r.record(func(incoming *Incoming) error {
		if incoming.Round != from {
			return fmt.Errorf("volume %s holds round %d of the copy, not %d", r.volume, incoming.Round, from)
		}
		incoming.Round = roundUnderWay
		return nil
	})
}

// Confirm records that a round is on the disk whole.
func (r *Received) Confirm(round int) error {
	return r.record(func(incoming *Incoming) error {
		incoming.Round = round
		return nil
	})
}

func (r *Received) record(change func(*Incoming) error) error {
	s := r.store
	s.mu.Lock()
	defer s.mu.Unlock()
	record, err := s.volume(r.volume)
	if err != nil {
		return err
	}
	if record.Incoming == nil || record.Incoming.Copy != r.copy {
		return fmt.Errorf("volume %s is not one this copy writes", r.volume)
	}
	if err := change(record.Incoming); err != nil {
		return err
	}
	return writeRecord(s.files.volumeRecord(r.volume), record)
}

// Wanted refuses to go on once the volume was deleted, as when its move was cancelled.
func (r *Received) Wanted() error {
	if !names(r.store.files.volumeImage(r.volume), r.file) {
		return fmt.Errorf("volume %s was deleted while it was copied", r.volume)
	}
	return nil
}

func (r *Received) ReadAt(data []byte, offset int64) (int, error) { return r.file.ReadAt(data, offset) }
func (r *Received) WriteAt(data []byte, offset int64) (int, error) {
	return r.file.WriteAt(data, offset)
}

// Punch makes a range read as zeros.
func (r *Received) Punch(offset, length int64) error { return Punch(r.file, offset, length) }

// Sync writes the image out and drops it from memory, so what is read next is what the disk holds.
func (r *Received) Sync() error {
	if err := r.file.Sync(); err != nil {
		return err
	}
	forget(r.file, 0, 0)
	return nil
}

// Written are the ranges that hold data, in order.
func (r *Received) Written() ([]Range, error) {
	extents, err := extentsOf(r.file)
	return Changes(nil, extents), err
}

// Close closes the image; its volume stays one that cannot be mounted unless Finish ended the copy.
func (r *Received) Close() error { return r.file.Close() }

// Finish ends a copy whose last round is written: the volume's filesystem must mount, read-only below directory, before
// anything else may mount it. appVolume is the control plane's id of the Volume it now holds, empty when not told.
func (r *Received) Finish(ctx context.Context, directory, appVolume string) error {
	s := r.store
	if err := s.checkReceived(ctx, r.volume, filepath.Join(directory, r.volume)); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	record, err := s.volume(r.volume)
	if err != nil {
		return err
	}
	record.Incoming = nil
	if appVolume != "" {
		record.Moved = &Moved{AppVolume: appVolume, At: time.Now().UTC()}
	}
	return writeRecord(s.files.volumeRecord(r.volume), record)
}

func (s *Store) checkReceived(ctx context.Context, volume, target string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	image := s.files.volumeImage(volume)
	state, err := imageAttachment(ctx, image)
	if err != nil {
		return err
	}
	if err := s.attachAndMount(ctx, image, target, state, true); err != nil {
		return fmt.Errorf("the copied volume %s does not mount: %w", volume, err)
	}
	if _, err := s.config.Host(ctx, "umount", target); err != nil {
		return err
	}
	if state, err = imageAttachment(ctx, image); err != nil {
		return err
	}
	if state.attached {
		if err := detachLoop(ctx, state.loop); err != nil {
			return err
		}
	}
	return removeIfExists(target)
}
