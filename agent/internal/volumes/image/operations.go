package image

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Format is how a new volume's XFS is made: Owner owns its root directory (root's when nil), and ExtentSizeHint, in
// bytes, replaces the store's hint on its image (0 keeps the store's).
type Format struct {
	Owner          *Owner
	ExtentSizeHint int64
}

// Owner is a user and group ID.
type Owner struct{ UID, GID int }

// protoFile is mkfs.xfs's proto file for an empty filesystem whose root, mode 0755 as mkfs.xfs makes it, belongs to
// owner: a boot image name it ignores, the block and inode counts (0, mkfs's), then the root directory.
func protoFile(owner Owner) string {
	return fmt.Sprintf("/dev/null\n0 0\nd--755 %d %d\n$\n", owner.UID, owner.GID)
}

// ResizeVolume grows a volume's image to at least required bytes, then, when the volume is attached, its loop device
// (losetup --set-capacity) and, when it is mounted, its XFS (xfs_growfs) while the containers keep writing. A volume
// not attached grows its XFS the next time it is staged. A smaller size keeps the current one.
func (s *Store) ResizeVolume(ctx context.Context, volume string, required int64) (Volume, error) {
	record, err := s.GrowVolume(volume, required)
	if err != nil {
		return Volume{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	state, err := imageAttachment(ctx, s.files.volumeImage(record.Name))
	if err != nil || !state.attached {
		return record, err
	}
	if _, err := run(ctx, "losetup", "--set-capacity", state.loop.Name); err != nil {
		return Volume{}, err
	}
	if len(state.mounts) > 0 {
		if _, err := s.config.Host(ctx, "xfs_growfs", "-d", state.mounts[0]); err != nil {
			return Volume{}, err
		}
	}
	return record, nil
}

// Orphan is meta/orphan/<name>.json: an image the control plane did not know, kept under orphan/.
type Orphan struct {
	Name          string    `json:"name"`
	SizeBytes     int64     `json:"sizeBytes"`
	Created       time.Time `json:"created"`
	QuarantinedAt time.Time `json:"quarantinedAt"`
}

// Quarantine moves a volume the control plane does not know to orphan/ with its record, where it is kept and
// reported, never deleted. A mounted volume is refused; one already quarantined, or that does not
// exist, needs nothing. A name orphan/ already holds gets the time as a suffix, so nothing there is replaced.
func (s *Store) Quarantine(ctx context.Context, volume string) (Orphan, error) {
	if validName(volume) != nil {
		return Orphan{}, fmt.Errorf("volume %s %w", volume, ErrNotFound)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	record, found, err := readRecord[Volume](s.files.volumeRecord(volume))
	if err != nil {
		return Orphan{}, err
	}
	image := s.files.volumeImage(volume)
	if _, err := os.Stat(image); errors.Is(err, fs.ErrNotExist) {
		return Orphan{}, s.remove(image, s.files.volumeRecord(volume))
	}
	if !found {
		// An image whose record a crash lost between the image's rename and the record's.
		record = Volume{Name: volume}
		if info, err := os.Stat(image); err == nil {
			record.SizeBytes = info.Size()
		}
	}
	state, err := imageAttachment(ctx, image)
	if err != nil {
		return Orphan{}, err
	}
	if len(state.mounts) > 0 {
		return Orphan{}, fmt.Errorf("volume %s %w: it is mounted at %v", volume, ErrInUse, state.mounts)
	}
	now := time.Now().UTC()
	name := volume
	if _, err := os.Stat(s.files.orphanImage(name)); err == nil {
		name = volume + "." + now.Format("20060102T150405Z")
	}
	orphan := Orphan{Name: name, SizeBytes: record.SizeBytes, Created: record.Created, QuarantinedAt: now}
	if err := writeRecord(s.files.orphanRecord(name), orphan); err != nil {
		return Orphan{}, err
	}
	if err := os.Rename(image, s.files.orphanImage(name)); err != nil {
		return Orphan{}, errors.Join(err, removeIfExists(s.files.orphanRecord(name)))
	}
	if err := syncDirectory(filepath.Dir(s.files.orphanImage(name))); err != nil {
		return Orphan{}, err
	}
	return orphan, s.remove(image, s.files.volumeRecord(volume))
}

// Usage is every image on the volume filesystem: each volume's size, the bytes it takes, its snapshots and whether
// it is mounted, each quarantined image and each returned copy. LeftoverBytes is the full size of the unfinished images
// that cannot be removed yet.
type Usage struct {
	Volumes       []VolumeUsage
	Orphans       []OrphanUsage
	Returned      []ReturnedUsage
	LeftoverBytes int64
}

// VolumeUsage is one volume's image.
type VolumeUsage struct {
	Name           string
	SizeBytes      int64
	AllocatedBytes int64
	Snapshots      int
	Mounted        bool
	Moved          *Moved
}

// OrphanUsage is one quarantined image.
type OrphanUsage struct {
	Orphan
	AllocatedBytes int64
}

// Usage lists every image, an image without a record (a crash between the image and its record) included, by name.
func (s *Store) Usage(ctx context.Context) (Usage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	leftover, err := s.clearLeftovers()
	if err != nil {
		return Usage{}, err
	}
	names, err := imageNames(filepath.Dir(s.files.volumeImage("x")))
	if err != nil {
		return Usage{}, err
	}
	snapshots, err := readRecords[Snapshot](s.files.snapshotRecordDirectory())
	if err != nil {
		return Usage{}, err
	}
	mounted, err := mountedImages(ctx)
	if err != nil {
		return Usage{}, err
	}
	usage := Usage{LeftoverBytes: leftover}
	for _, name := range names {
		image := s.files.volumeImage(name)
		info, err := os.Stat(image)
		if err != nil {
			continue
		}
		allocated, err := allocatedOf(image)
		if err != nil {
			return Usage{}, err
		}
		identity, _ := identityOf(image)
		record, _, err := readRecord[Volume](s.files.volumeRecord(name))
		if err != nil {
			return Usage{}, err
		}
		usage.Volumes = append(usage.Volumes, VolumeUsage{Name: name, SizeBytes: info.Size(),
			AllocatedBytes: allocated, Snapshots: snapshotsOf(snapshots, name), Mounted: mounted[identity],
			Moved: record.Moved})
	}
	orphans, err := readRecords[Orphan](s.files.orphanRecordDirectory())
	if err != nil {
		return Usage{}, err
	}
	for _, orphan := range orphans {
		allocated, err := allocatedOf(s.files.orphanImage(orphan.Name))
		if err != nil {
			continue
		}
		usage.Orphans = append(usage.Orphans, OrphanUsage{Orphan: orphan, AllocatedBytes: allocated})
	}
	usage.Returned, err = s.returnedUsage()
	return usage, err
}

// imageNames are the names of the images in a directory, sorted; temporary files are not images.
func imageNames(directory string) ([]string, error) {
	entries, err := os.ReadDir(directory)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, entry := range entries {
		name, isImage := strings.CutSuffix(entry.Name(), ".img")
		if isImage && entry.Type().IsRegular() && validName(name) == nil {
			names = append(names, name)
		}
	}
	return names, nil
}

// mountedImages answers, for each image file attached to a loop device, whether that device is mounted.
func mountedImages(ctx context.Context) (map[fileIdentity]bool, error) {
	loops, err := listLoops(ctx)
	if err != nil {
		return nil, err
	}
	mounts, err := readMounts()
	if err != nil {
		return nil, err
	}
	mounted := map[fileIdentity]bool{}
	for _, loop := range loops {
		identity := fileIdentity{device: loop.BackingDevice, inode: uint64(loop.BackingInode)}
		mounted[identity] = mounted[identity] || len(mountsOf(mounts, loop.Device)) > 0
	}
	return mounted, nil
}

// Stage mounts a volume at <Staging>/<volume> for the containers that bind it, attaching its image to a loop device
// with direct I/O and 4096-byte sectors and mounting its XFS with nouuid (a clone has its source's UUID) and noatime,
// in the host's mount namespace. A volume grown while it was not attached grows its XFS here. With owner, an empty
// root directory still owned by root becomes the owner's, as a Pod's fsGroup does for a new volume. A volume already
// staged is answered as it is.
func (s *Store) Stage(ctx context.Context, volume string, owner *Owner) (string, error) {
	return s.stage(ctx, s.config.Staging, volume, owner)
}

// MountAt mounts a volume at <directory>/<volume> for the Agent's own use, such as a volume copy (volumes.copy):
// outside Staging, whose mounts no container binds the runtime unmounts. Read-write, or with readOnly read-only and only
// while nothing else mounts it, so nothing writes to it meanwhile. UnmountAt undoes it.
func (s *Store) MountAt(ctx context.Context, directory, volume string, readOnly bool) (string, error) {
	if !readOnly {
		return s.stage(ctx, directory, volume, nil)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.wholeVolume(volume); err != nil {
		return "", err
	}
	target := filepath.Join(directory, volume)
	state, err := imageAttachment(ctx, s.files.volumeImage(volume))
	if err != nil {
		return "", err
	}
	if len(state.mounts) > 0 {
		return "", fmt.Errorf("volume %s %w: it is mounted at %v", volume, ErrInUse, state.mounts)
	}
	if err := s.attachAndMount(ctx, s.files.volumeImage(volume), target, state, true); err != nil {
		return "", fmt.Errorf("mounting volume %s: %w", volume, err)
	}
	return target, nil
}

// UnmountAt unmounts what MountAt mounted at <directory>/<volume>; one not mounted needs nothing.
func (s *Store) UnmountAt(ctx context.Context, directory, volume string) error {
	return s.unstage(ctx, directory, volume)
}

func (s *Store) stage(ctx context.Context, directory, volume string, owner *Owner) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.wholeVolume(volume); err != nil {
		return "", err
	}
	target := filepath.Join(directory, volume)
	state, err := imageAttachment(ctx, s.files.volumeImage(volume))
	if err != nil {
		return "", err
	}
	if !slices.Contains(state.mounts, target) {
		if err := s.mount(ctx, volume, target, state); err != nil {
			return "", err
		}
	}
	if owner != nil {
		if err := adoptEmptyRoot(target, *owner); err != nil {
			return "", err
		}
	}
	return target, nil
}

func (s *Store) mount(ctx context.Context, volume, target string, state attachment) error {
	if err := s.attachAndMount(ctx, s.files.volumeImage(volume), target, state, false); err != nil {
		return fmt.Errorf("mounting volume %s: %w", volume, err)
	}
	if _, err := s.config.Host(ctx, "xfs_growfs", "-d", target); err != nil {
		s.log.Warn("a volume's filesystem did not grow to its image", "volume", volume, "error", err)
	}
	return nil
}

// attachAndMount attaches image to a loop device with direct I/O and 4096-byte sectors and mounts its XFS at target with
// nouuid (a clone or a snapshot has its source's UUID) and noatime, ro when readOnly. A loop device already attached is
// used only while it is mounted: one attached without a mount is being detached (the kernel clears it on its last
// close, and a mount racing that finds no filesystem) or was left by a crash, so it is detached first and the image
// attached anew. The loop device stays writable even when readOnly: XFS replays a log left by the freeze or by a crash
// on an ro mount too, which only completes what the image already holds, and refuses to mount without it.
func (s *Store) attachAndMount(ctx context.Context, image, target string, state attachment, readOnly bool) error {
	loop := state.loop
	if state.attached && len(state.mounts) == 0 {
		if err := detachLoop(ctx, state.loop); err != nil {
			return err
		}
		state.attached = false
	}
	if !state.attached {
		attached, err := attachLoop(ctx, image)
		if err != nil {
			return err
		}
		loop = attached
	}
	if err := os.MkdirAll(target, 0o700); err != nil {
		return err
	}
	options := "nouuid,noatime"
	if readOnly {
		options = "ro," + options
	}
	if _, err := s.config.Host(ctx, "mount", "-t", "xfs", "-o", options, loop.Name, target); err != nil {
		if len(state.mounts) == 0 {
			_ = detachLoop(context.WithoutCancel(ctx), loop)
		}
		return err
	}
	return nil
}

// attachLoop attaches image to a free loop device with direct I/O and 4096-byte sectors.
func attachLoop(ctx context.Context, image string) (loopDevice, error) {
	identity, err := identityOf(image)
	if err != nil {
		return loopDevice{}, err
	}
	output, err := run(ctx, "losetup", "--find", "--show", "--direct-io=on", "--sector-size", "4096", image)
	if err != nil {
		return loopDevice{}, err
	}
	return loopDevice{Name: strings.TrimSpace(string(output)), BackingDevice: identity.device,
		BackingInode: number(identity.inode)}, nil
}

// StageSnapshot mounts a snapshot read-only at <Staging>/<snapshot> for the task that reads it, such as a Volume
// Backup's, so nothing it runs changes the snapshot. A snapshot already staged is answered as it is.
func (s *Store) StageSnapshot(ctx context.Context, snapshot string) (string, error) {
	if validName(snapshot) != nil {
		return "", fmt.Errorf("snapshot %s %w", snapshot, ErrNotFound)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, found, err := readRecord[Snapshot](s.files.snapshotRecord(snapshot)); err != nil || !found {
		return "", errors.Join(err, fmt.Errorf("snapshot %s %w", snapshot, ErrNotFound))
	}
	target := filepath.Join(s.config.Staging, snapshot)
	image := s.files.snapshotImage(snapshot)
	state, err := imageAttachment(ctx, image)
	if err != nil {
		return "", err
	}
	if slices.Contains(state.mounts, target) {
		return target, nil
	}
	if err := s.attachAndMount(ctx, image, target, state, true); err != nil {
		return "", fmt.Errorf("mounting snapshot %s: %w", snapshot, err)
	}
	return target, nil
}

// adoptEmptyRoot gives an empty root directory owned by root to owner.
func adoptEmptyRoot(root string, owner Owner) error {
	uid, gid, err := ownerOf(root)
	if err != nil || uid != 0 || gid != 0 || (owner.UID == 0 && owner.GID == 0) {
		return err
	}
	directory, err := os.Open(root)
	if err != nil {
		return err
	}
	defer directory.Close()
	if _, err := directory.Readdirnames(1); !errors.Is(err, io.EOF) {
		return nil
	}
	return os.Chown(root, owner.UID, owner.GID)
}

// Unstage unmounts a staged volume or snapshot and detaches its loop device; one not staged needs nothing.
func (s *Store) Unstage(ctx context.Context, volume string) error {
	return s.unstage(ctx, s.config.Staging, volume)
}

func (s *Store) unstage(ctx context.Context, directory, volume string) error {
	if validName(volume) != nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	target := filepath.Join(directory, volume)
	image := s.files.volumeImage(volume)
	if _, found, err := readRecord[Snapshot](s.files.snapshotRecord(volume)); err != nil {
		return err
	} else if found {
		image = s.files.snapshotImage(volume)
	}
	state, err := imageAttachment(ctx, image)
	if err != nil {
		return err
	}
	if slices.Contains(state.mounts, target) {
		if _, err := s.config.Host(ctx, "umount", target); err != nil {
			return fmt.Errorf("unmounting volume %s: %w", volume, err)
		}
		state.mounts = slices.DeleteFunc(state.mounts, func(point string) bool { return point == target })
	}
	if state.attached && len(state.mounts) == 0 {
		if err := detachLoop(ctx, state.loop); err != nil {
			return err
		}
	}
	return removeIfExists(target)
}

// Staged lists the volumes mounted under Staging, sorted.
func (s *Store) Staged() ([]string, error) {
	mounts, err := readMounts()
	if err != nil {
		return nil, err
	}
	var staged []string
	for _, entry := range mounts {
		if filepath.Dir(entry.mountPoint) == filepath.Clean(s.config.Staging) {
			staged = append(staged, filepath.Base(entry.mountPoint))
		}
	}
	slices.Sort(staged)
	return slices.Compact(staged), nil
}

// OwnerUID is the user that owns path.
func OwnerUID(path string) (int, error) {
	uid, _, err := ownerOf(path)
	return uid, err
}
