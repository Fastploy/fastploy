package runtime

import (
	"context"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"slices"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

const (
	// housekeepingEvery is how often the Agent collects images and old logs.
	housekeepingEvery = 5 * time.Minute
	// logRetention is how long the logs of a container that is gone stay after their last write.
	logRetention = 24 * time.Hour
)

// Image is an image in Namespace: its name and when it was pulled.
type Image struct {
	Name    string
	Created time.Time
}

// ImageStore is what housekeeping needs of containerd; Containerd implements it.
type ImageStore interface {
	// Images is every image in Namespace.
	Images(ctx context.Context) ([]Image, error)
	// ContainerImages is every container in Namespace, running or not, with the image it was made from.
	ContainerImages(ctx context.Context) (map[string]string, error)
	// RemoveImage deletes an image and waits until containerd removed the content and snapshots nothing else uses.
	RemoveImage(ctx context.Context, name string) error
}

// Housekeeping keeps the root filesystem out of its reserve (volumes.Reserve), which containerd's image store fills
// otherwise: it removes the images no container and no Replica of the applied document uses, oldest first, once the
// root's free space falls under one and a half times the reserve, until it is back over twice that; so images nobody
// needs are gone before Volumes run short of room; and it deletes the log directories of containers that are gone,
// such as ones removed while the Agent was stopped, a day after their last write.
type Housekeeping struct {
	Store ImageStore
	Logs  Logs
	// Desired is the applied document's Replicas, false before the Agent knows one: Reconciler.Desired.
	Desired func() ([]v1.Replica, bool)
	// Root is the root filesystem's free space and its reserve: volumes.Volumes.RootSpace.
	Root func() (freeBytes, reserveBytes int64, err error)
	Now  func() time.Time
}

// Run passes at once and every 5 minutes until ctx ends.
func (h Housekeeping) Run(ctx context.Context) {
	ticker := time.NewTicker(housekeepingEvery)
	defer ticker.Stop()
	for {
		h.Pass(ctx)
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Pass collects images and old logs once. Before the Agent knows a document, it touches nothing: the Replicas it
// would name may not have their containers yet.
func (h Housekeeping) Pass(ctx context.Context) {
	replicas, known := h.Desired()
	if !known {
		return
	}
	containers, err := h.Store.ContainerImages(ctx)
	if err != nil {
		if ctx.Err() == nil {
			slog.Warn("housekeeping: Fastploy's containerd does not answer", "error", err)
		}
		return
	}
	h.collectImages(ctx, containers, replicas)
	h.removeOldLogs(containers, replicas)
}

// collectThresholds are the root's free space under which image collection starts and at which it stops.
func collectThresholds(reserveBytes int64) (start, stop int64) {
	return reserveBytes * 3 / 2, reserveBytes * 2
}

// unusedImages are the images no container and no Replica uses, as its image or an image mount, oldest first.
func unusedImages(images []Image, containers map[string]string, replicas []v1.Replica) []Image {
	used := map[string]bool{}
	for _, image := range containers {
		used[image] = true
	}
	for _, replica := range replicas {
		used[replica.Spec.Image] = true
		// A database's extension images, mounted into its container.
		if replica.Spec.ImageMounts != nil {
			for _, mount := range replica.Spec.ImageMounts.Images {
				used[mount.Image] = true
			}
		}
	}
	unused := slices.DeleteFunc(slices.Clone(images), func(image Image) bool { return used[image.Name] })
	slices.SortStableFunc(unused, func(a, b Image) int { return a.Created.Compare(b.Created) })
	return unused
}

func (h Housekeeping) collectImages(ctx context.Context, containers map[string]string, replicas []v1.Replica) {
	free, reserve, err := h.Root()
	if err != nil {
		slog.Warn("housekeeping: the root filesystem's free space is unknown", "error", err)
		return
	}
	start, stop := collectThresholds(reserve)
	if free >= start {
		return
	}
	images, err := h.Store.Images(ctx)
	if err != nil {
		slog.Warn("housekeeping: the images are unknown", "error", err)
		return
	}
	for _, image := range unusedImages(images, containers, replicas) {
		if err := h.Store.RemoveImage(ctx, image.Name); err != nil {
			slog.Warn("housekeeping: an unused image was not removed", "image", image.Name, "error", err)
			continue
		}
		before := free
		if free, _, err = h.Root(); err != nil {
			return
		}
		slog.Info("housekeeping: removed an image no container or Replica uses", "image", image.Name,
			"freed", volumes.Gibs(free-before), "free", volumes.Gibs(free), "reserve", volumes.Gibs(reserve))
		if free >= stop {
			return
		}
	}
	slog.Warn("housekeeping: the root filesystem stays low on space with every unused image removed",
		"free", volumes.Gibs(free), "reserve", volumes.Gibs(reserve))
}

// removeOldLogs deletes the log directories that belong to no container and no Replica, once nothing was written in
// them for logRetention.
func (h Housekeeping) removeOldLogs(containers map[string]string, replicas []v1.Replica) {
	entries, err := os.ReadDir(h.Logs.Directory)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) {
			slog.Warn("housekeeping: the logs directory cannot be read", "error", err)
		}
		return
	}
	kept := map[string]bool{}
	for _, replica := range replicas {
		kept[replica.ID] = true
	}
	cutoff := h.Now().Add(-logRetention)
	for _, entry := range entries {
		id := entry.Name()
		if _, exists := containers[id]; exists || kept[id] || !entry.IsDir() {
			continue
		}
		if written, err := lastWrite(h.Logs.dir(id)); err != nil || written.After(cutoff) {
			continue
		}
		if err := h.Logs.Remove(id); err != nil {
			slog.Warn("housekeeping: old logs were not removed", "container", id, "error", err)
			continue
		}
		slog.Info("housekeeping: removed the logs of a container that is gone", "container", id)
	}
}

// lastWrite is the newest modification time of a directory and the files in it.
func lastWrite(dir string) (time.Time, error) {
	info, err := os.Stat(dir)
	if err != nil {
		return time.Time{}, err
	}
	newest := info.ModTime()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return time.Time{}, err
	}
	for _, entry := range entries {
		if info, err := entry.Info(); err == nil && info.ModTime().After(newest) {
			newest = info.ModTime()
		}
	}
	return newest, nil
}
