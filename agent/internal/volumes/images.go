package volumes

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// StagingDirectory is where a Server mounts each volume its containers bind: on /run, so a reboot leaves no mount
// point behind.
const StagingDirectory = "/run/fastploy/volumes"

// Images runs the volume kinds (volume.create, volume.resize, volume.delete, volume.quarantine, volume.snapshot,
// volume.snapshotDelete and volume.clone) on the images of the volume filesystem, stages volumes for containers, and sends the storage report. The image store opens on first
// use, once the filesystem is mounted: before install step 6, or when boot could not mount it, every operation fails
// with the reason and the report says it.
type Images struct {
	Volumes Volumes
	// Config is the image store's; Root is the volume filesystem's mount point.
	Config image.Config
	// Post sends a storage report (POST /v1/reports/storage).
	Post func(ctx context.Context, body []byte) error
	Now  func() time.Time
	// Copies is where a volume copied to this Server is mounted once; CopyDirectory when empty.
	Copies string

	mu     sync.Mutex
	store  *image.Store
	report chan struct{}
	opened chan struct{}
	// sending are the copies this Agent sends now.
	sending map[string]bool
}

// SystemImages is the running Server's.
func SystemImages(post func(ctx context.Context, body []byte) error) *Images {
	volumes := System()
	return &Images{Volumes: volumes, Post: post, Now: time.Now, Config: image.Config{Root: volumes.Paths.Mount,
		ThawTimer: true, Staging: StagingDirectory, Host: image.InHostNamespace, Space: func() (int64, int64, error) {
			space, err := volumes.Space()
			return space.SizeBytes, space.FreeBytes, err
		}}}
}

// Store is the image store, opened once the volume filesystem is mounted as it must be.
func (i *Images) Store(ctx context.Context) (*image.Store, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.store != nil {
		return i.store, nil
	}
	facts := i.Volumes.Facts(ctx)
	if facts == nil {
		return nil, ErrNotMade
	}
	if facts.Error != nil {
		return nil, fmt.Errorf("the volume filesystem: %s", *facts.Error)
	}
	store, err := image.Open(i.Config)
	if err != nil {
		return nil, err
	}
	store.ThawMounted(ctx)
	removeArchiveSnapshots(ctx, store)
	unmountCopies(ctx, store, valueOrText(i.Copies, CopyDirectory))
	i.store = store
	return store, nil
}

// archiveSnapshot marks the snapshots SnapshotForArchive takes, which only the Agent knows.
const archiveSnapshot = ".archive-"

// removeArchiveSnapshots deletes the snapshots an archive took before the Agent stopped mid-download: nothing reads
// them once the Agent restarted, and they would count against the volume's 10.
func removeArchiveSnapshots(ctx context.Context, store *image.Store) {
	snapshots, err := store.Snapshots("")
	if err != nil {
		slog.Warn("cannot list snapshots to remove an archive's", "error", err)
		return
	}
	for _, snapshot := range snapshots {
		if !strings.Contains(snapshot.Name, archiveSnapshot) {
			continue
		}
		err := errors.Join(store.Unstage(ctx, snapshot.Name), store.DeleteSnapshot(ctx, snapshot.Name))
		if err != nil {
			slog.Warn("an archive's snapshot stays", "snapshot", snapshot.Name, "error", err)
		}
	}
}

// SnapshotForArchive snapshots a volume and stages the snapshot read-only, for an archive of its files while no
// container binds it (runtime.VolumeArchives); release unmounts and deletes the snapshot.
func (i *Images) SnapshotForArchive(ctx context.Context, volume string) (string, func(), error) {
	store, err := i.Store(ctx)
	if err != nil {
		return "", nil, err
	}
	name := volume + archiveSnapshot + i.Now().UTC().Format("20060102T150405.000000000")
	if _, err := store.CreateSnapshot(ctx, name, volume); err != nil {
		return "", nil, err
	}
	release := func() {
		cleanup := context.WithoutCancel(ctx)
		if err := errors.Join(store.Unstage(cleanup, name), store.DeleteSnapshot(cleanup, name)); err != nil {
			slog.Warn("an archive's snapshot stays until the Agent restarts", "snapshot", name, "error", err)
		}
	}
	root, err := store.StageSnapshot(ctx, name)
	if err != nil {
		release()
		return "", nil, err
	}
	return root, release, nil
}

// OpenReturned opens a returned copy's image for download, with its SHA-256 (runtime.VolumeArchives).
func (i *Images) OpenReturned(ctx context.Context, volume string) (io.ReadCloser, string, error) {
	store, err := i.Store(ctx)
	if err != nil {
		return nil, "", err
	}
	image, record, err := store.OpenReturned(volume)
	if err != nil {
		return nil, "", err
	}
	return image, record.SHA256, nil
}

// Executors are the volume kinds' executors.
func (i *Images) Executors() map[v1.Kind]work.Executor {
	return map[v1.Kind]work.Executor{
		v1.KindVolumeCreate:     i.operation(i.create),
		v1.KindVolumeResize:     i.operation(i.resize),
		v1.KindVolumeDelete:     i.operation(i.delete),
		v1.KindVolumeQuarantine: i.operation(i.quarantine),
		v1.KindVolumeReturn:     i.operation(i.giveBack),
		v1.KindVolumeSnapshot:   i.operation(i.snapshot),
		v1.KindVolumeSnapshotDelete: i.operation(func(ctx context.Context, store *image.Store, payload any) (any,
			error) {
			name := payload.(*v1.VolumeSnapshotDelete).Snapshot
			return nil, errors.Join(store.DeleteSnapshot(ctx, name), store.ForgetCopy(ctx, "", name, 0))
		}),
		v1.KindVolumeClone: i.operation(i.clone),
	}
}

// operation opens the store, runs one volume operation and asks for a storage report, since the images changed.
func (i *Images) operation(do func(context.Context, *image.Store, any) (any, error)) work.Executor {
	return func(ctx context.Context, _ v1.Work, payload any) work.Outcome {
		store, err := i.Store(ctx)
		if err != nil {
			return work.Failed(err)
		}
		data, err := do(ctx, store, payload)
		i.Changed()
		if err != nil {
			return work.Failed(err)
		}
		return work.Outcome{State: v1.ResultSucceeded, Data: data}
	}
}

func (i *Images) create(ctx context.Context, store *image.Store, payload any) (any, error) {
	create := payload.(*v1.VolumeCreate)
	format := image.Format{}
	if create.Owner != nil {
		format.Owner = &image.Owner{UID: create.Owner.UID, GID: create.Owner.GID}
	}
	if create.ExtentSizeHintBytes != nil {
		format.ExtentSizeHint = *create.ExtentSizeHintBytes
	}
	volume, err := store.CreateVolume(ctx, create.Volume, image.Size{Required: create.SizeBytes}, image.Source{},
		format)
	if err != nil {
		return nil, err
	}
	return &v1.VolumeResult{SizeBytes: volume.SizeBytes}, nil
}

// snapshot copies a volume atomically: synced, frozen under a transient thaw timer, one FICLONE, thawed, then made
// durable and renamed into place (image.Store.CreateSnapshot).
func (i *Images) snapshot(ctx context.Context, store *image.Store, payload any) (any, error) {
	request := payload.(*v1.VolumeSnapshot)
	snapshot, err := store.CreateSnapshot(ctx, request.Snapshot, request.Volume)
	if err != nil {
		return nil, err
	}
	return &v1.VolumeSnapshotResult{SizeBytes: snapshot.SizeBytes, BlockedMicroseconds: snapshot.BlockedMicroseconds},
		nil
}

// clone makes a volume from a snapshot of this Server: a restore point's, or the copy a restore saved first.
func (i *Images) clone(ctx context.Context, store *image.Store, payload any) (any, error) {
	request := payload.(*v1.VolumeClone)
	volume, err := store.CreateVolume(ctx, request.Volume, image.Size{Required: request.SizeBytes},
		image.Source{Snapshot: request.Snapshot, Replaces: request.Replaces}, image.Format{})
	if err != nil {
		return nil, err
	}
	return &v1.VolumeResult{SizeBytes: volume.SizeBytes}, nil
}

func (i *Images) resize(ctx context.Context, store *image.Store, payload any) (any, error) {
	resize := payload.(*v1.VolumeResize)
	volume, err := store.ResizeVolume(ctx, resize.Volume, resize.SizeBytes)
	if err != nil {
		return nil, err
	}
	return &v1.VolumeResult{SizeBytes: volume.SizeBytes}, nil
}

func (i *Images) delete(ctx context.Context, store *image.Store, payload any) (any, error) {
	return nil, store.DeleteVolume(ctx, payload.(*v1.VolumeDelete).Volume)
}

func (i *Images) quarantine(ctx context.Context, store *image.Store, payload any) (any, error) {
	orphan, err := store.Quarantine(ctx, payload.(*v1.VolumeQuarantine).Volume)
	if err == nil && orphan.Name != "" {
		slog.Warn("quarantined a volume the control plane does not know", "volume", orphan.Name)
	}
	return nil, err
}

// giveBack moves a volume restored on another Server to returned/ (image.Store.Return) and answers its SHA-256.
func (i *Images) giveBack(ctx context.Context, store *image.Store, payload any) (any, error) {
	record, found, err := store.Return(ctx, payload.(*v1.VolumeReturn).Volume)
	if err != nil {
		return nil, err
	}
	if !found {
		return &v1.VolumeReturnResult{}, nil
	}
	slog.Warn("kept a volume restored on another Server in returned/", "volume", record.Name, "sha256", record.SHA256)
	return &v1.VolumeReturnResult{Found: true, SizeBytes: record.SizeBytes, SHA256: &record.SHA256}, nil
}

// Changed asks for a storage report soon.
func (i *Images) Changed() {
	i.mu.Lock()
	if i.report == nil {
		i.report = make(chan struct{}, 1)
	}
	report := i.report
	i.mu.Unlock()
	select {
	case report <- struct{}{}:
	default:
	}
}

// Report sends a storage report every interval and soon after each change, until ctx ends; a failed one is retried
// at the next.
func (i *Images) Report(ctx context.Context, every time.Duration) {
	i.Changed()
	i.mu.Lock()
	report := i.report
	i.mu.Unlock()
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-report:
		}
		if err := i.send(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("the storage report was not sent", "error", err)
		}
	}
}

func (i *Images) send(ctx context.Context) error {
	report, made := i.Collect(ctx)
	if !made {
		return nil
	}
	body, err := v1.Encode(report)
	if err != nil {
		return err
	}
	return i.Post(ctx, body)
}

// maxReportedImages keeps the report within the control plane's schema.
const maxReportedImages = 10_000

// Collect is the storage report: the filesystem, every image with its size and use, and the quarantined ones. made is
// false before install step 6, when there is nothing to report.
func (i *Images) Collect(ctx context.Context) (report v1.StorageReport, made bool) {
	report = v1.StorageReport{CollectedAt: i.Now().UTC(), Volumes: []v1.VolumeImageUsage{},
		Orphans: []v1.OrphanImage{}, Returned: []v1.ReturnedImage{}}
	fail := func(err error) (v1.StorageReport, bool) {
		message := err.Error()
		if len(message) > maxErrorBytes {
			message = strings.ToValidUTF8(message[:maxErrorBytes], "")
		}
		report.Error = &message
		return report, true
	}
	store, err := i.Store(ctx)
	if errors.Is(err, ErrNotMade) {
		return report, false
	}
	if err != nil {
		return fail(err)
	}
	filesystem, err := i.Volumes.Filesystem(ctx)
	if err != nil {
		return fail(err)
	}
	report.Filesystem = filesystem
	i.forgetOldCopies(ctx, store)
	usage, err := store.Usage(ctx)
	if err != nil {
		return fail(err)
	}
	report.LeftoverBytes = usage.LeftoverBytes
	for _, volume := range usage.Volumes[:min(len(usage.Volumes), maxReportedImages)] {
		reported := v1.VolumeImageUsage{ID: volume.Name, SizeBytes: volume.SizeBytes,
			AllocatedBytes: volume.AllocatedBytes, Snapshots: volume.Snapshots, Mounted: volume.Mounted}
		if moved := volume.Moved; moved != nil {
			reported.Moved = &v1.MovedVolume{AppVolume: moved.AppVolume, At: moved.At}
		}
		report.Volumes = append(report.Volumes, reported)
	}
	for _, orphan := range usage.Orphans[:min(len(usage.Orphans), maxReportedImages)] {
		report.Orphans = append(report.Orphans, v1.OrphanImage{ID: orphan.Name, SizeBytes: orphan.SizeBytes,
			AllocatedBytes: orphan.AllocatedBytes, QuarantinedAt: orphan.QuarantinedAt})
	}
	for _, copy := range usage.Returned[:min(len(usage.Returned), maxReportedImages)] {
		report.Returned = append(report.Returned, v1.ReturnedImage{ID: copy.Name, SizeBytes: copy.SizeBytes,
			AllocatedBytes: copy.AllocatedBytes, ReturnedAt: copy.ReturnedAt, SHA256: copy.SHA256})
	}
	return report, true
}

// Filesystem is the volume filesystem's state for the storage report: where it lives, its size and use, reflink, and
// whether its loop device has direct I/O.
func (v Volumes) Filesystem(ctx context.Context) (*v1.VolumeFilesystem, error) {
	choice, err := v.state()
	if err != nil {
		return nil, err
	}
	space, err := v.Space()
	if err != nil {
		return nil, err
	}
	info, err := v.Host.Run(ctx, "xfs_info", v.Paths.Mount)
	filesystem := &v1.VolumeFilesystem{Kind: "device", Device: choice.Device, SizeBytes: space.SizeBytes,
		FreeBytes: space.FreeBytes, UsedBytes: space.SizeBytes - space.FreeBytes,
		Reflink: err == nil && strings.Contains(string(info), "reflink=1")}
	if choice.Device != "" {
		return filesystem, nil
	}
	devices, err := v.loopsOf(ctx)
	if err != nil {
		return nil, err
	}
	if len(devices) == 0 {
		return nil, errors.New("the loop file is not attached")
	}
	filesystem.Kind, filesystem.Device = "loop", v.pick(devices).Name
	directIO := v.checkLoop(filesystem.Device) == nil
	filesystem.DirectIO = &directIO
	return filesystem, nil
}

// checkVolume is install step 11's volume, made and deleted at each check.
const checkVolume = "fastploy-install-check"

// Check is install step 11's check of the volume filesystem: a volume is made with an owner, staged as a container's
// would be, written and synced, read back, unstaged and deleted. One a failed check left is removed first.
func (i *Images) Check(ctx context.Context) (string, error) {
	store, err := i.Store(ctx)
	if err != nil {
		return "", err
	}
	start := time.Now()
	if err := errors.Join(store.Unstage(ctx, checkVolume), store.DeleteVolume(ctx, checkVolume)); err != nil {
		return "", fmt.Errorf("an earlier check's volume: %w", err)
	}
	owner := &image.Owner{UID: 65534, GID: 65534}
	if _, err := store.CreateVolume(ctx, checkVolume, image.Size{}, image.Source{}, image.Format{Owner: owner}); err != nil {
		return "", fmt.Errorf("making a volume: %w", err)
	}
	checked := checkStaged(ctx, store)
	cleaned := errors.Join(store.Unstage(ctx, checkVolume), store.DeleteVolume(ctx, checkVolume))
	if err := errors.Join(checked, cleaned); err != nil {
		return "", err
	}
	return fmt.Sprintf("A volume was made, mounted, written, read and deleted in %d ms.",
		time.Since(start).Milliseconds()), nil
}

func checkStaged(ctx context.Context, store *image.Store) error {
	path, err := store.Stage(ctx, checkVolume, nil)
	if err != nil {
		return fmt.Errorf("mounting a volume: %w", err)
	}
	if uid, err := image.OwnerUID(path); err != nil || uid != 65534 {
		return fmt.Errorf("a new volume's root belongs to %d, not its owner (%v)", uid, err)
	}
	want := []byte("fastploy volume check\n")
	if err := writeSynced(filepath.Join(path, "check"), want); err != nil {
		return fmt.Errorf("writing to a volume: %w", err)
	}
	got, err := os.ReadFile(filepath.Join(path, "check"))
	if err != nil || !bytes.Equal(got, want) {
		return fmt.Errorf("reading a volume back: %q, %v", got, err)
	}
	return nil
}

func writeSynced(path string, data []byte) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	return file.Close()
}

// Stage mounts a volume for the containers that bind it (runtime.Volumes): an empty new root becomes owner's. A
// storage report follows soon, since the control plane sends no delete of an image the report lists mounted.
func (i *Images) Stage(ctx context.Context, volume string, owner *v1.ContainerUser) (string, error) {
	store, err := i.Store(ctx)
	if err != nil {
		return "", err
	}
	var imageOwner *image.Owner
	if owner != nil {
		imageOwner = &image.Owner{UID: owner.UID, GID: owner.GID}
	}
	path, err := store.Stage(ctx, volume, imageOwner)
	if err == nil {
		i.Changed()
	}
	return path, err
}

// StageSnapshot mounts a snapshot read-only for the task that reads it (runtime.Volumes).
func (i *Images) StageSnapshot(ctx context.Context, snapshot string) (string, error) {
	store, err := i.Store(ctx)
	if err != nil {
		return "", err
	}
	return store.StageSnapshot(ctx, snapshot)
}

// Unstage unmounts a volume no container binds any more. A storage report follows soon, so the control plane deletes
// a deleted App's image as soon as its stopped container let go of it.
func (i *Images) Unstage(ctx context.Context, volume string) error {
	store, err := i.Store(ctx)
	if err != nil {
		return err
	}
	if err := store.Unstage(ctx, volume); err != nil {
		return err
	}
	i.Changed()
	return nil
}

// Staged lists the staged volumes; none while the volume filesystem is not mounted, since none could be.
func (i *Images) Staged(ctx context.Context) ([]string, error) {
	store, err := i.Store(ctx)
	if err != nil {
		return nil, nil
	}
	return store.Staged()
}
