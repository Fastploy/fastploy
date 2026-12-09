package runtime

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// ImageViews makes read-only views of images' root filesystems in containerd's snapshotter: Containerd on a Server.
type ImageViews interface {
	// View pulls the image when containerd does not have it and answers the mounts of a read-only view of its root
	// filesystem under key: made once however often it is asked, and kept from containerd's garbage collection until
	// RemoveView.
	View(ctx context.Context, image, key string) ([]HostMount, error)
	// RemoveView removes the view; one that is not there needs nothing.
	RemoveView(ctx context.Context, key string) error
	// Views lists the keys of the views that start with prefix.
	Views(ctx context.Context, prefix string) ([]string, error)
}

// HostMount is one mount as mount(8) takes it: a type ("bind" binds Source), a source and options.
type HostMount struct {
	Type    string
	Source  string
	Options []string
}

// MountHost makes the mounts behind image mounts in the host's mount namespace, where containerd and every container see
// them: the Agent's sandbox has a namespace of its own, which receives the host's mounts but sends none back.
type MountHost interface {
	// Share makes directory, made when missing, a mount point of its own with shared propagation, once.
	Share(ctx context.Context, directory string) error
	// Mount mounts a view's mounts at target, made when missing, read-only.
	Mount(ctx context.Context, mounts []HostMount, target string) error
	// Release unmounts directory and every mount below it, and removes it; one that is not there needs nothing.
	Release(ctx context.Context, directory string) error
	// Mounted says whether path is a mount point in the host's namespace.
	Mounted(path string) (bool, error)
}

// SystemImageMountsDirectory holds a directory per container with image mounts, on /run, so a reboot leaves none.
const SystemImageMountsDirectory = "/run/fastploy/image-mounts"

// imageViewPrefix starts the key of every view an image mount holds: fastploy-image/<container>/<name>.
const imageViewPrefix = "fastploy-image/"

// errNoImageMounts is a spec with image mounts on an Agent that cannot make them.
var errNoImageMounts = errors.New("this Server cannot mount images into containers")

// withImageMounts mounts each container's images: every image's view under the container's own directory, a shared
// mount the container binds at the spec's root with slave propagation, so an image mounted there later, while the
// container runs, appears in it at once. Removing the container unmounts its directory and removes its views. The views
// and mounts a container removed while the Agent was down left behind go before the first container is made or removed.
type withImageMounts struct {
	Runtime
	views     ImageViews
	host      MountHost
	directory string

	mu     sync.Mutex
	loaded bool
}

func newWithImageMounts(runtime Runtime, views ImageViews, host MountHost, directory string) *withImageMounts {
	if directory == "" {
		directory = SystemImageMountsDirectory
	}
	return &withImageMounts{Runtime: runtime, views: views, host: host, directory: directory}
}

func (w *withImageMounts) containerDirectory(id string) string { return filepath.Join(w.directory, id) }

func viewKey(id, name string) string { return imageViewPrefix + id + "/" + name }

// Create mounts the spec's images under the container's directory and binds it, then makes the container.
func (w *withImageMounts) Create(ctx context.Context, create Create) error {
	mounts := create.Spec.ImageMounts
	if mounts == nil {
		return w.Runtime.Create(ctx, create)
	}
	if w.views == nil || w.host == nil {
		return errNoImageMounts
	}
	if err := w.load(ctx); err != nil {
		return err
	}
	views, err := w.prepare(ctx, create.ID, mounts.Images)
	w.mu.Lock()
	defer w.mu.Unlock()
	if err != nil {
		return errors.Join(err, w.release(ctx, create.ID))
	}
	directory := w.containerDirectory(create.ID)
	if err := w.host.Share(ctx, directory); err != nil {
		return errors.Join(fmt.Errorf("the image mounts' directory: %w", err), w.release(ctx, create.ID))
	}
	for _, image := range mounts.Images {
		if err := w.host.Mount(ctx, views[image.Name], filepath.Join(directory, image.Name)); err != nil {
			return errors.Join(fmt.Errorf("mounting the image %s: %w", image.Name, err), w.release(ctx, create.ID))
		}
	}
	create.Mounts = append(slices.Clone(create.Mounts), Mount{Source: directory, Destination: mounts.Root, Images: true})
	if err := w.Runtime.Create(ctx, create); err != nil {
		return errors.Join(err, w.release(ctx, create.ID))
	}
	return nil
}

// Ensure mounts the images of a running container's spec that are not mounted yet, such as an extension enabled after
// it started; the images it has keep their mounts. A container whose directory is gone, removed meanwhile, gets
// nothing.
func (w *withImageMounts) Ensure(ctx context.Context, id string, mounts *v1.ImageMounts) error {
	if mounts == nil || len(mounts.Images) == 0 {
		return nil
	}
	if w.views == nil || w.host == nil {
		return errNoImageMounts
	}
	directory := w.containerDirectory(id)
	var missing []v1.ImageMount
	for _, image := range mounts.Images {
		mounted, err := w.host.Mounted(filepath.Join(directory, image.Name))
		if err != nil {
			return err
		}
		if !mounted {
			missing = append(missing, image)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	views, err := w.prepare(ctx, id, missing)
	if err != nil {
		return err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if shared, err := w.host.Mounted(directory); err != nil || !shared {
		// Removed while its images were pulled: the views it made go too.
		return errors.Join(err, w.removeViews(ctx, id))
	}
	for _, image := range missing {
		if err := w.host.Mount(ctx, views[image.Name], filepath.Join(directory, image.Name)); err != nil {
			return fmt.Errorf("mounting the image %s: %w", image.Name, err)
		}
		slog.Info("mounted an image into a running container", "container", id, "image", image.Name)
	}
	return nil
}

// prepare pulls each image and makes its view for the container, by image name.
func (w *withImageMounts) prepare(ctx context.Context, id string, images []v1.ImageMount) (map[string][]HostMount, error) {
	views := make(map[string][]HostMount, len(images))
	for _, image := range images {
		mounts, err := w.views.View(ctx, image.Image, viewKey(id, image.Name))
		if err != nil {
			return nil, fmt.Errorf("the image %s (%s): %w", image.Name, image.Image, err)
		}
		views[image.Name] = mounts
	}
	return views, nil
}

// Remove removes the container, then its image mounts and views.
func (w *withImageMounts) Remove(ctx context.Context, id string) error {
	if err := w.Runtime.Remove(ctx, id); err != nil {
		return err
	}
	if w.views == nil || w.host == nil {
		return nil
	}
	if err := w.load(ctx); err != nil {
		return err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.release(ctx, id)
}

// release unmounts the container's directory and removes its views; w.mu is held.
func (w *withImageMounts) release(ctx context.Context, id string) error {
	return errors.Join(w.host.Release(ctx, w.containerDirectory(id)), w.removeViews(ctx, id))
}

func (w *withImageMounts) removeViews(ctx context.Context, id string) error {
	keys, err := w.views.Views(ctx, imageViewPrefix+id+"/")
	if err != nil {
		return err
	}
	var failures []error
	for _, key := range keys {
		if err := w.views.RemoveView(ctx, key); err != nil {
			failures = append(failures, fmt.Errorf("removing the view %s: %w", key, err))
		}
	}
	return errors.Join(failures...)
}

// load releases, once, the image mounts and views of containers that are gone.
func (w *withImageMounts) load(ctx context.Context) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.loaded {
		return nil
	}
	containers, err := w.Runtime.List(ctx)
	if err != nil {
		return err
	}
	present := map[string]bool{}
	for _, container := range containers {
		present[container.ID] = true
	}
	gone := map[string]bool{}
	entries, err := os.ReadDir(w.directory)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	for _, entry := range entries {
		if !present[entry.Name()] {
			gone[entry.Name()] = true
		}
	}
	keys, err := w.views.Views(ctx, imageViewPrefix)
	if err != nil {
		return err
	}
	for _, key := range keys {
		if id, _, ok := strings.Cut(strings.TrimPrefix(key, imageViewPrefix), "/"); ok && !present[id] {
			gone[id] = true
		}
	}
	var failures []error
	for _, id := range slices.Sorted(maps.Keys(gone)) {
		slog.Info("releasing the image mounts of a container that is gone", "container", id)
		if err := w.release(ctx, id); err != nil {
			failures = append(failures, err)
		}
	}
	if err := errors.Join(failures...); err != nil {
		return err
	}
	w.loaded = true
	return nil
}

// validateImageMounts refuses a root that is not an absolute, clean path below /, a name that cannot name a
// directory or appears twice, and an image not named by its digest.
func validateImageMounts(mounts *v1.ImageMounts) error {
	if mounts == nil {
		return nil
	}
	if !archivePath(mounts.Root) || mounts.Root == "/" {
		return fmt.Errorf("the image mounts' root %q is not an absolute, clean path below /", mounts.Root)
	}
	seen := map[string]bool{}
	for _, image := range mounts.Images {
		if !imageMountName.MatchString(image.Name) {
			return fmt.Errorf("the image mount %q cannot name a directory", image.Name)
		}
		if seen[image.Name] {
			return fmt.Errorf("the image mount %s appears twice", image.Name)
		}
		seen[image.Name] = true
		if !byDigest.MatchString(image.Image) {
			return fmt.Errorf("the image %q of %s is not named by its digest", image.Image, image.Name)
		}
	}
	return nil
}
