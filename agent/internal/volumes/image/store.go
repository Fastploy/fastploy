// Package image keeps the volumes on a Server's volume filesystem: each volume is a sparse image file with its own XFS,
// attached through a loop device when a container mounts it. A snapshot is a reflink copy (FICLONE) of the image, taken
// while the volume's filesystem is frozen when it is mounted; a clone or a restore is a reflink copy of a volume or a
// snapshot.
package image

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"time"
)

// Config is one Server's volume images.
type Config struct {
	// Root is the volume filesystem's mount point, an XFS with reflink=1.
	Root string
	// ExtentSizeHint and CowExtentSizeHint, in bytes, are set on each new image while it is empty. 0 keeps
	// XFS's default.
	ExtentSizeHint, CowExtentSizeHint int64
	// ThawTimer arms a transient systemd service before each freeze that thaws the filesystem as it stops, and a
	// timer that stops it 15 s later, so neither an Agent killed mid-freeze nor the Server's shutdown leaves it frozen.
	// Needs systemd-run and fsfreeze.
	ThawTimer bool
	// Staging is where a volume is mounted for the containers that bind it (/run/fastploy/volumes on a Server):
	// <Staging>/<volume>.
	Staging string
	// Host runs mount, umount and xfs_growfs in the host's mount namespace, where containerd sees what they mount
	// (the sandboxed Agent has its own); run when nil.
	Host Command
	// Space is what Volumes may fill and how much of that is free; the filesystem's own when nil.
	Space  func() (totalBytes, freeBytes int64, err error)
	Logger *slog.Logger
}

// Command runs a program and returns its standard output; a failure carries its standard error.
type Command func(ctx context.Context, name string, args ...string) ([]byte, error)

// Store creates, copies and deletes the volume images of one volume filesystem. Every call that reads or changes
// them holds one lock, which trades concurrency for simple, ordered state.
type Store struct {
	config Config
	files  layout
	log    *slog.Logger
	// systemd runs systemd-run and systemctl for the thaw units.
	systemd Command
	mu      sync.Mutex
	// sending are the volumes a copy reads from their image itself, which nothing may mount meanwhile.
	sending map[string]bool
}

var (
	// ErrNotFound is a volume or snapshot that does not exist.
	ErrNotFound = errors.New("does not exist")
	// ErrExists is a name already taken by a volume or snapshot made otherwise.
	ErrExists = errors.New("already exists")
	// ErrNoRoom is a volume or snapshot the volume filesystem has no room for.
	ErrNoRoom = errors.New("does not fit")
	// ErrInUse is a volume still mounted.
	ErrInUse = errors.New("is in use")
)

// name is a volume or snapshot name. It becomes a file name and part of a systemd unit name, so it holds only letters,
// digits, dots, dashes and underscores and starts with neither a dot nor a dash.
var name = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$`)

func validName(value string) error {
	if !name.MatchString(value) {
		return fmt.Errorf("name %q must be 1 to 128 letters, digits, dots, dashes and underscores, not starting with "+
			"a dot or a dash", value)
	}
	return nil
}

// Open checks the configuration and prepares the volume filesystem's directories.
func Open(config Config) (*Store, error) {
	if config.ExtentSizeHint < 0 || config.CowExtentSizeHint < 0 {
		return nil, errors.New("extent size hints must not be negative")
	}
	info, err := os.Stat(config.Root)
	if err != nil {
		return nil, fmt.Errorf("volume filesystem: %w", err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("volume filesystem %s is not a directory", config.Root)
	}
	store := &Store{config: config, files: layout{root: config.Root}, log: config.Logger, systemd: run,
		sending: map[string]bool{}}
	if store.log == nil {
		store.log = slog.Default()
	}
	if store.config.Host == nil {
		store.config.Host = run
	}
	if store.config.Space == nil {
		store.config.Space = func() (int64, int64, error) { return filesystemSpace(config.Root) }
	}
	for _, directory := range store.files.directories() {
		if err := os.MkdirAll(directory, 0o700); err != nil {
			return nil, err
		}
	}
	if _, err := store.clearLeftovers(); err != nil {
		store.log.Warn("what an interrupted copy left was not removed", "error", err)
	}
	return store, nil
}

// Source is what a new volume copies: nothing, one snapshot, or one volume.
type Source struct {
	Snapshot string
	Volume   string
	// Replaces is the volume the copy takes the place of. Only one of the two is written at a time, so they are
	// promised that room once.
	Replaces string
}

func (s Source) String() string {
	switch {
	case s.Snapshot != "":
		return "snapshot/" + s.Snapshot
	case s.Volume != "":
		return "volume/" + s.Volume
	}
	return ""
}

// imageSource is the image a new volume or snapshot copies.
type imageSource struct {
	image     string
	sizeBytes int64
	// volume is the source volume's name when the source is a volume: a copy of a mounted one freezes it first.
	volume string
}

func (s *Store) source(source Source) (imageSource, error) {
	switch {
	case source.Snapshot != "" && source.Volume != "":
		return imageSource{}, errors.New("a volume copies one snapshot or one volume, not both")
	case source.Snapshot != "":
		record, found, err := readRecord[Snapshot](s.files.snapshotRecord(source.Snapshot))
		if err != nil {
			return imageSource{}, err
		}
		if !found || validName(source.Snapshot) != nil {
			return imageSource{}, fmt.Errorf("snapshot %s %w", source.Snapshot, ErrNotFound)
		}
		return imageSource{image: s.files.snapshotImage(record.Name), sizeBytes: record.SizeBytes}, nil
	case source.Volume != "":
		record, err := s.wholeVolume(source.Volume)
		if err != nil {
			return imageSource{}, err
		}
		return imageSource{image: s.files.volumeImage(record.Name), sizeBytes: record.SizeBytes, volume: record.Name},
			nil
	}
	return imageSource{}, nil
}

func (s *Store) volume(volume string) (Volume, error) {
	if validName(volume) != nil {
		return Volume{}, fmt.Errorf("volume %s %w", volume, ErrNotFound)
	}
	record, found, err := readRecord[Volume](s.files.volumeRecord(volume))
	if err != nil {
		return Volume{}, err
	}
	if !found {
		return Volume{}, fmt.Errorf("volume %s %w", volume, ErrNotFound)
	}
	return record, nil
}

// wholeVolume is a volume that may be read or mounted: not one still being copied here, nor one a copy reads.
func (s *Store) wholeVolume(volume string) (Volume, error) {
	record, err := s.volume(volume)
	if err != nil {
		return Volume{}, err
	}
	if record.Incoming != nil {
		return Volume{}, fmt.Errorf("volume %s %w: it is still being copied to this Server", volume, ErrInUse)
	}
	if s.sending[volume] {
		return Volume{}, fmt.Errorf("volume %s %w: it is being copied to another Server", volume, ErrInUse)
	}
	return record, nil
}

// CreateVolume makes a new image with its own XFS, formatted as format says, or a reflink copy of a snapshot or a
// volume of this Server (which keeps its source's format). Asked again for the same volume, it answers the volume it
// made.
func (s *Store) CreateVolume(ctx context.Context, volume string, size Size, from Source, format Format) (Volume, error) {
	if err := validName(volume); err != nil {
		return Volume{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	source, err := s.source(from)
	if err != nil {
		return Volume{}, err
	}
	sizeBytes, err := volumeSize(size, source.sizeBytes)
	if err != nil {
		return Volume{}, err
	}
	existing, found, err := readRecord[Volume](s.files.volumeRecord(volume))
	if err != nil {
		return Volume{}, err
	}
	if found {
		if existing.SizeBytes != sizeBytes || existing.Source != from.String() {
			return Volume{}, fmt.Errorf("volume %s %w with %d bytes from %q", volume, ErrExists, existing.SizeBytes,
				existing.Source)
		}
		return existing, nil
	}
	image := s.files.volumeImage(volume)
	unrecorded, err := sizeOf(image)
	if err != nil {
		return Volume{}, err
	}
	record := Volume{Name: volume, SizeBytes: sizeBytes, Created: time.Now().UTC(), Source: from.String(),
		Replaces: from.Replaces}
	shared, err := s.shared(record, source.image)
	if err != nil {
		return Volume{}, err
	}
	if err := s.reserve(sizeBytes, unrecorded+shared); err != nil {
		return Volume{}, err
	}
	return record, s.writeImage(image, func(temporary string) error {
		if source.image == "" {
			return s.makeImage(ctx, temporary, sizeBytes, format)
		}
		if _, err := s.copyImage(ctx, source, temporary, volume); err != nil {
			return err
		}
		if sizeBytes > source.sizeBytes {
			return os.Truncate(temporary, sizeBytes)
		}
		return nil
	}, func() error { return writeRecord(s.files.volumeRecord(volume), record) })
}

// shared is the room a copy of image takes over from the volume it replaces; none when that one is gone. The copy shares
// its blocks until they are written, and may write each again beside the original's, so that much must be free.
func (s *Store) shared(copy Volume, image string) (int64, error) {
	if copy.Replaces == "" {
		return 0, nil
	}
	volumes, err := readRecords[Volume](s.files.volumeRecordDirectory())
	if err != nil {
		return 0, err
	}
	shared := allocatedBytes(volumes) + copy.SizeBytes - allocatedBytes(append(volumes, copy))
	if shared == 0 {
		return 0, nil
	}
	written, err := allocatedOf(image)
	if err != nil {
		return 0, err
	}
	total, free, err := s.config.Space()
	if err != nil {
		return 0, err
	}
	if free < written {
		return 0, noRoomToRewrite(written, free, total)
	}
	return shared, nil
}

// writeImage makes image through a temporary file, so a failure or a crash never leaves a partial image under its
// name, then writes its record. The file stays locked until then, so clearLeftovers never takes it for one a killed
// Agent left.
func (s *Store) writeImage(image string, write func(temporary string) error, record func() error) error {
	temporary := image + temporarySuffix
	claimed, err := claim(temporary)
	if err != nil {
		return err
	}
	defer claimed.Close()
	if err := write(temporary); err != nil {
		return errors.Join(err, removeIfExists(temporary))
	}
	if err := os.Rename(temporary, image); err != nil {
		return err
	}
	if err := syncDirectory(filepath.Dir(image)); err != nil {
		return err
	}
	return record()
}

// reserve refuses a volume that would take the sum of volume sizes past the filesystem; size is the new size and
// current the bytes already promised to it: what the volume holds, for a growth, or what a copy shares with the volume
// it replaces.
func (s *Store) reserve(size, current int64) error {
	total, _, err := s.config.Space()
	if err != nil {
		return err
	}
	allocated, err := s.allocated()
	if err != nil {
		return err
	}
	if !fits(total, allocated-current, size) {
		return noRoom(size, allocated-current, total)
	}
	return nil
}

// allocated is the space promised on the filesystem: the size of every volume (allocatedBytes), every quarantined image
// and every returned copy, of those whose record is still to be written, and of what clearLeftovers cannot remove yet.
func (s *Store) allocated() (int64, error) {
	sum, err := s.clearLeftovers()
	if err != nil {
		return 0, err
	}
	volumes, err := readRecords[Volume](s.files.volumeRecordDirectory())
	if err != nil {
		return 0, err
	}
	orphans, err := readRecords[Orphan](s.files.orphanRecordDirectory())
	if err != nil {
		return 0, err
	}
	returned, err := readRecords[Returned](s.files.returnedRecordDirectory())
	if err != nil {
		return 0, err
	}
	unrecorded, err := s.unrecordedBytes(volumes, returned)
	if err != nil {
		return 0, err
	}
	sum += allocatedBytes(volumes) + unrecorded
	for _, orphan := range orphans {
		sum += orphan.SizeBytes
	}
	for _, copy := range returned {
		sum += copy.SizeBytes
	}
	return sum, nil
}

// GrowVolume grows a volume's image to at least required bytes; the loop device and the XFS inside grow when it is
// next attached, or by the caller when it is attached now. XFS never shrinks, so a smaller size keeps the current one.
func (s *Store) GrowVolume(volume string, required int64) (Volume, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, err := s.volume(volume)
	if err != nil || required <= record.SizeBytes {
		return record, err
	}
	size, err := volumeSize(Size{Required: required}, 0)
	if err != nil {
		return Volume{}, err
	}
	if err := s.reserve(size, record.SizeBytes); err != nil {
		return Volume{}, err
	}
	if err := os.Truncate(s.files.volumeImage(record.Name), size); err != nil {
		return Volume{}, err
	}
	record.SizeBytes = size
	return record, writeRecord(s.files.volumeRecord(record.Name), record)
}

// LargestSize is the size a volume could grow to: its own and what the filesystem has not promised to another.
func (s *Store) LargestSize(volume string) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, err := s.volume(volume)
	if err != nil {
		return 0, err
	}
	total, _, err := s.config.Space()
	if err != nil {
		return 0, err
	}
	allocated, err := s.allocated()
	if err != nil {
		return 0, err
	}
	return max(availableBytes(total, allocated-record.SizeBytes)/sizeStep*sizeStep, record.SizeBytes), nil
}

// DeleteVolume removes a volume's image and record, or its returned copy once the control plane stopped
// offering it. A mounted volume is refused; a loop device left attached without a mount (by a crash) is detached
// first, since it would keep the file's blocks. A volume that does not exist is already deleted.
func (s *Store) DeleteVolume(ctx context.Context, volume string) error {
	if validName(volume) != nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	image := s.files.volumeImage(volume)
	if _, err := os.Stat(image); errors.Is(err, fs.ErrNotExist) {
		return errors.Join(s.remove(image, s.files.volumeRecord(volume)), s.deleteReturned(volume))
	}
	state, err := imageAttachment(ctx, image)
	if err != nil {
		return err
	}
	if len(state.mounts) > 0 {
		return fmt.Errorf("volume %s %w: it is mounted at %v", volume, ErrInUse, state.mounts)
	}
	if state.attached {
		if err := detachLoop(ctx, state.loop); err != nil {
			return err
		}
	}
	return s.remove(image, s.files.volumeRecord(volume))
}

func (s *Store) remove(image, record string) error {
	for _, path := range []string{image, record} {
		if err := removeIfExists(path); err != nil {
			return err
		}
	}
	return syncDirectory(filepath.Dir(image))
}

// CreateSnapshot copies a volume's image with FICLONE, freezing its filesystem around the copy when it is mounted.
// Asked again for the same snapshot, it answers the snapshot it made.
func (s *Store) CreateSnapshot(ctx context.Context, snapshot, volume string) (Snapshot, error) {
	if err := validName(snapshot); err != nil {
		return Snapshot{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	source, err := s.source(Source{Volume: volume})
	if err != nil {
		return Snapshot{}, err
	}
	existing, found, err := readRecord[Snapshot](s.files.snapshotRecord(snapshot))
	if err != nil {
		return Snapshot{}, err
	}
	if found {
		if existing.SourceVolume != source.volume {
			return Snapshot{}, fmt.Errorf("snapshot %s %w of volume %s", snapshot, ErrExists, existing.SourceVolume)
		}
		return existing, nil
	}
	if err := s.snapshotAllowed(source.volume); err != nil {
		return Snapshot{}, err
	}
	record := Snapshot{Name: snapshot, SourceVolume: source.volume, SizeBytes: source.sizeBytes}
	if err := s.writeImage(s.files.snapshotImage(snapshot), func(temporary string) error {
		timing, err := s.copyImage(ctx, source, temporary, "snapshot "+snapshot)
		record.Created, record.BlockedMicroseconds = time.Now().UTC(), timing.blocked.Microseconds()
		return err
	}, func() error { return writeRecord(s.files.snapshotRecord(snapshot), record) }); err != nil {
		return Snapshot{}, err
	}
	return record, nil
}

// snapshotAllowed refuses a snapshot when the volume has its 10 already, or when less than 20% of the filesystem is
// physically free, once what interrupted copies left is removed.
func (s *Store) snapshotAllowed(volume string) error {
	if _, err := s.clearLeftovers(); err != nil {
		return err
	}
	snapshots, err := readRecords[Snapshot](s.files.snapshotRecordDirectory())
	if err != nil {
		return err
	}
	if snapshotsOf(snapshots, volume) >= maxSnapshotsPerVolume {
		return fmt.Errorf("a snapshot %w: volume %s already has %d snapshots", ErrNoRoom, volume,
			maxSnapshotsPerVolume)
	}
	total, free, err := s.config.Space()
	if err != nil {
		return err
	}
	if !snapshotRoom(total, free) {
		return fmt.Errorf("a snapshot %w: only %s of %s are free, and a snapshot needs 20%%", ErrNoRoom,
			readableBytes(free), readableBytes(total))
	}
	return nil
}

// DeleteSnapshot removes a snapshot's image and record; one that does not exist is already deleted. A snapshot a
// task still has staged is refused; a loop device a crash left attached without a mount is detached first.
func (s *Store) DeleteSnapshot(ctx context.Context, snapshot string) error {
	if validName(snapshot) != nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	image := s.files.snapshotImage(snapshot)
	if _, err := os.Stat(image); errors.Is(err, fs.ErrNotExist) {
		return s.remove(image, s.files.snapshotRecord(snapshot))
	}
	state, err := imageAttachment(ctx, image)
	if err != nil {
		return err
	}
	if len(state.mounts) > 0 {
		return fmt.Errorf("snapshot %s %w: it is mounted at %v", snapshot, ErrInUse, state.mounts)
	}
	if state.attached {
		if err := detachLoop(ctx, state.loop); err != nil {
			return err
		}
	}
	return s.remove(image, s.files.snapshotRecord(snapshot))
}

// Snapshots lists the snapshots of one volume, or every snapshot when volume is empty, sorted by name.
func (s *Store) Snapshots(volume string) ([]Snapshot, error) {
	s.mu.Lock()
	snapshots, err := readRecords[Snapshot](s.files.snapshotRecordDirectory())
	s.mu.Unlock()
	if err != nil || volume == "" {
		return snapshots, err
	}
	var selected []Snapshot
	for _, snapshot := range snapshots {
		if snapshot.SourceVolume == volume {
			selected = append(selected, snapshot)
		}
	}
	return selected, nil
}

// Available is what the filesystem has left after every volume's full size, for placement.
func (s *Store) Available() (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	total, _, err := s.config.Space()
	if err != nil {
		return 0, err
	}
	allocated, err := s.allocated()
	if err != nil {
		return 0, err
	}
	return availableBytes(total, allocated), nil
}

// ThawMounted thaws every mounted volume and stops the thaw units an earlier Agent left, in case it died while one was
// frozen or armed. It runs when the Agent starts.
func (s *Store) ThawMounted(ctx context.Context) {
	s.mu.Lock()
	defer s.mu.Unlock()
	volumes, err := readRecords[Volume](s.files.volumeRecordDirectory())
	if err != nil {
		s.log.Warn("cannot list volumes to thaw", "error", err)
		return
	}
	for _, volume := range volumes {
		if s.config.ThawTimer {
			s.clearThaws(ctx, volume.Name)
		}
		state, err := imageAttachment(ctx, s.files.volumeImage(volume.Name))
		if err != nil {
			s.log.Warn("cannot read a volume's mounts to thaw it", "volume", volume.Name, "error", err)
			continue
		}
		for _, mountPoint := range state.mounts {
			if err := thawIfFrozen(mountPoint); err != nil {
				s.log.Warn("cannot thaw a volume", "volume", volume.Name, "mount", mountPoint, "error", err)
			}
		}
	}
}

// layout is where a volume filesystem keeps its files: images under v/, s/, orphan/ and returned/,
// records under meta/.
type layout struct{ root string }

func (l layout) volumeImage(name string) string   { return filepath.Join(l.root, "v", name+".img") }
func (l layout) snapshotImage(name string) string { return filepath.Join(l.root, "s", name+".img") }
func (l layout) orphanImage(name string) string   { return filepath.Join(l.root, "orphan", name+".img") }
func (l layout) orphanRecordDirectory() string    { return filepath.Join(l.root, "meta", "orphan") }
func (l layout) returnedImage(name string) string {
	return filepath.Join(l.root, "returned", name+".img")
}
func (l layout) returnedRecordDirectory() string { return filepath.Join(l.root, "meta", "returned") }
func (l layout) returnedRecord(name string) string {
	return filepath.Join(l.returnedRecordDirectory(), name+".json")
}
func (l layout) orphanRecord(name string) string {
	return filepath.Join(l.orphanRecordDirectory(), name+".json")
}
func (l layout) volumeRecordDirectory() string   { return filepath.Join(l.root, "meta", "v") }
func (l layout) snapshotRecordDirectory() string { return filepath.Join(l.root, "meta", "s") }
func (l layout) volumeRecord(name string) string {
	return filepath.Join(l.volumeRecordDirectory(), name+".json")
}
func (l layout) snapshotRecord(name string) string {
	return filepath.Join(l.snapshotRecordDirectory(), name+".json")
}

// directories are created at start, so every later write is a create or a rename inside one of them.
func (l layout) directories() []string {
	return []string{
		filepath.Join(l.root, "v"),
		filepath.Join(l.root, "s"),
		filepath.Join(l.root, "orphan"),
		filepath.Join(l.root, "returned"),
		l.volumeRecordDirectory(),
		l.snapshotRecordDirectory(),
		l.orphanRecordDirectory(),
		l.returnedRecordDirectory(),
	}
}

// thawUnit is the transient systemd timer that thaws a volume's filesystem if the Agent dies while it is frozen.
func thawUnit(volume string) string { return "fastploy-thaw-" + volume }

// thawServiceUnit is the transient systemd service whose stop thaws a volume's filesystem: the timer's, the Agent's
// or the Server's shutdown.
func thawServiceUnit(volume string) string { return "fastploy-frozen-" + volume }
