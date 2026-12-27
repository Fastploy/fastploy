package image

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// copySnapshot marks the snapshots a copy to another Server takes, which only the Agent knows: <copy>.move-<round>.
const copySnapshot = ".move-"

// State is a volume's content at one moment, to read for a copy: a snapshot of it, or the image itself while nothing
// mounts it.
type State struct {
	Size    int64
	file    *os.File
	extents []Extent
	release func()
}

// open reads where the image's blocks are; release runs once the state is closed, or here when that fails.
func open(image string, release func()) (*State, error) {
	file, err := os.Open(image)
	if err != nil {
		release()
		return nil, err
	}
	state := &State{file: file, release: release}
	info, err := file.Stat()
	if err == nil {
		state.Size = info.Size()
		state.extents, err = extentsOf(file)
	}
	if err != nil {
		state.Close()
		return nil, err
	}
	return state, nil
}

// Since are the ranges that differ from an earlier state of the same volume, which must still be open: every written
// one when before is nil.
func (s *State) Since(before *State) []Range {
	var earlier []Extent
	if before != nil {
		earlier = before.extents
	}
	changes := Changes(earlier, s.extents)
	// The last block may reach past the end of the file.
	for index := len(changes) - 1; index >= 0; index-- {
		if over := changes[index].Offset + changes[index].Length - s.Size; over > 0 {
			changes[index].Length -= over
		}
		if changes[index].Length > 0 {
			break
		}
		changes = changes[:index]
	}
	return changes
}

// ReadAt reads the volume's content, keeping none of it in the page cache.
func (s *State) ReadAt(data []byte, offset int64) (int, error) {
	count, err := s.file.ReadAt(data, offset)
	forget(s.file, offset, int64(count))
	return count, err
}

// Written are the ranges that hold data, in order.
func (s *State) Written() ([]Range, error) { return s.Since(nil), nil }

// Close lets go of the state; a snapshot stays until ForgetCopy.
func (s *State) Close() {
	_ = s.file.Close()
	s.release()
}

// SnapshotForCopy takes a copy's next snapshot of a volume while its containers keep writing. What they wrote that is
// still in memory is written out first, or it would all be left for the end of the copy, which its App waits for. The
// filesystem is not frozen: FICLONE sees the image at one moment, and only the last state a copy sends, read with
// nothing mounting the volume, has to be a clean one.
func (s *Store) SnapshotForCopy(ctx context.Context, volume, copy string, round int) (*State, error) {
	name := copySnapshotName(copy, round)
	if err := validName(name); err != nil {
		return nil, err
	}
	// Outside the lock: it may take long, and the store has other volumes to serve.
	mounted, err := imageAttachment(ctx, s.files.volumeImage(volume))
	if err != nil {
		return nil, err
	}
	for _, mountPoint := range mounted.mounts[:min(len(mounted.mounts), 1)] {
		if err := syncFilesystem(mountPoint); err != nil {
			return nil, err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	source, err := s.source(Source{Volume: volume})
	if err != nil {
		return nil, err
	}
	if err := s.roomToCopy(copyStartsAbove); err != nil {
		return nil, err
	}
	record := Snapshot{Name: name, SourceVolume: volume, SizeBytes: source.sizeBytes, Created: time.Now().UTC()}
	image := s.files.snapshotImage(name)
	if err := s.writeImage(image, func(temporary string) error {
		return errors.Join(reflink(source.image, temporary), syncFile(temporary))
	}, func() error { return writeRecord(s.files.snapshotRecord(name), record) }); err != nil {
		return nil, err
	}
	return open(image, func() {})
}

func copySnapshotName(copy string, round int) string {
	return copy + copySnapshot + strconv.Itoa(round)
}

// LastForCopy opens the snapshot a copy sent last, with its round. There must be exactly one: the earlier ones go once
// the receiver holds the next.
func (s *Store) LastForCopy(volume, copy string) (*State, int, error) {
	snapshots, err := s.Snapshots(volume)
	if err != nil {
		return nil, 0, err
	}
	var last string
	for _, snapshot := range snapshots {
		if !strings.HasPrefix(snapshot.Name, copy+copySnapshot) {
			continue
		}
		if last != "" {
			return nil, 0, fmt.Errorf("volume %s has two snapshots of one copy, %s and %s", volume, last, snapshot.Name)
		}
		last = snapshot.Name
	}
	round, err := strconv.Atoi(strings.TrimPrefix(last, copy+copySnapshot))
	if last == "" || err != nil {
		return nil, 0, fmt.Errorf("the snapshot of volume %s this copy sent last %w", volume, ErrNotFound)
	}
	state, err := open(s.files.snapshotImage(last), func() {})
	return state, round, err
}

// OpenForCopy opens a volume's image itself, for the end of a copy: refused while anything mounts it, and nothing
// mounts it until the state is closed.
func (s *Store) OpenForCopy(ctx context.Context, volume string) (*State, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.wholeVolume(volume); err != nil {
		return nil, err
	}
	image := s.files.volumeImage(volume)
	state, err := imageAttachment(ctx, image)
	if err != nil {
		return nil, err
	}
	if len(state.mounts) > 0 {
		return nil, fmt.Errorf("volume %s %w: it is mounted at %v", volume, ErrInUse, state.mounts)
	}
	if state.attached {
		if err := detachLoop(ctx, state.loop); err != nil {
			return nil, err
		}
	}
	s.sending[volume] = true
	opened, err := open(image, func() {})
	if err != nil {
		delete(s.sending, volume)
		return nil, err
	}
	opened.release = func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.sending, volume)
	}
	return opened, nil
}

// ForgetCopy deletes a copy's snapshots except the one of round keep; 0 keeps none.
func (s *Store) ForgetCopy(ctx context.Context, volume, copy string, keep int) error {
	snapshots, err := s.Snapshots(volume)
	if err != nil {
		return err
	}
	for _, snapshot := range snapshots {
		if strings.HasPrefix(snapshot.Name, copy+copySnapshot) && snapshot.Name != copySnapshotName(copy, keep) {
			err = errors.Join(err, s.DeleteSnapshot(ctx, snapshot.Name))
		}
	}
	return err
}

// ForgetOldCopies deletes the snapshots of copies that never ended, taken before the given time. A copy under way takes
// a new one with each round, and its end follows its last within minutes; running says which still send.
func (s *Store) ForgetOldCopies(ctx context.Context, before time.Time, running func(copy string) bool) error {
	snapshots, err := s.Snapshots("")
	if err != nil {
		return err
	}
	for _, snapshot := range snapshots {
		copy, _, isCopy := strings.Cut(snapshot.Name, copySnapshot)
		if isCopy && snapshot.Created.Before(before) && !running(copy) {
			err = errors.Join(err, s.DeleteSnapshot(ctx, snapshot.Name))
		}
	}
	return err
}

const (
	// copyStartsAbove and copyEndsBelow are the free share of the volume filesystem, in percent, a copy's snapshot
	// needs and the one it gives up at: what the volume writes meanwhile goes beside the snapshot.
	copyStartsAbove = 5
	copyEndsBelow   = 2
)

// RoomToGoOn refuses to keep a copy's snapshot while the volume filesystem runs full.
func (s *Store) RoomToGoOn() error { return s.roomToCopy(copyEndsBelow) }

func (s *Store) roomToCopy(percent int64) error {
	total, free, err := filesystemSpace(s.files.root)
	if err != nil {
		return err
	}
	if free*100 < total*percent {
		return fmt.Errorf("a copy while its App runs %w: only %s of %s are free, and it needs %d%%", ErrNoRoom,
			readableBytes(free), readableBytes(total), percent)
	}
	return nil
}
