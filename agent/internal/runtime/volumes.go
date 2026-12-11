package runtime

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"sync"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// LabelVolumes names the volumes a container binds, comma-separated: a restarted Agent counts each volume's users from
// it, so it unmounts nothing a container still binds.
const LabelVolumes = "fastploy.com/volumes"

// Volumes stages the volume filesystem's volumes for the containers that bind them (agent/internal/volumes).
type Volumes interface {
	// Stage mounts a volume at its staging directory, once however often it is asked, and answers the directory. With
	// owner, a new volume's empty root becomes the owner's.
	Stage(ctx context.Context, volume string, owner *v1.ContainerUser) (string, error)
	// StageSnapshot mounts a snapshot read-only at its staging directory, once however often it is asked.
	StageSnapshot(ctx context.Context, snapshot string) (string, error)
	// Unstage unmounts a volume or a snapshot; one not staged needs nothing.
	Unstage(ctx context.Context, volume string) error
	// Staged lists the staged volumes.
	Staged(ctx context.Context) ([]string, error)
	// Opened closes when volumes can next be staged again, such as once a filesystem boot could not mount is mounted.
	Opened() <-chan struct{}
}

// errNoVolumes is a spec with volumes on a Server whose Agent cannot stage them.
var errNoVolumes = errors.New("this Server cannot mount volumes: its volume filesystem is not open")

// withVolumes stages each container's volumes when it is made and unstages each volume once no container binds it.
// The users of each volume are counted by container, from the containers' labels after a restart, before the first
// container is made or removed.
type withVolumes struct {
	Runtime
	volumes Volumes

	mu     sync.Mutex
	loaded bool
	// users are, for each volume, the containers that bind it.
	users map[string]map[string]bool
}

func newWithVolumes(runtime Runtime, volumes Volumes) *withVolumes {
	return &withVolumes{Runtime: runtime, volumes: volumes, users: map[string]map[string]bool{}}
}

// Create stages the container's volumes and binds them, then makes it.
func (w *withVolumes) Create(ctx context.Context, create Create) error {
	if len(create.Spec.Volumes) == 0 {
		return w.Runtime.Create(ctx, create)
	}
	if w.volumes == nil {
		return errNoVolumes
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.load(ctx); err != nil {
		return err
	}
	names := make([]string, 0, len(create.Spec.Volumes))
	for _, volume := range create.Spec.Volumes {
		name, path, err := w.stage(ctx, volume, create.Spec.User)
		if err == nil {
			w.use(name, create.ID)
		}
		if err != nil {
			return errors.Join(fmt.Errorf("the volume %s: %w", volume.Volume, err), w.release(ctx, create.ID))
		}
		names = append(names, name)
		create.Mounts = append(create.Mounts, Mount{Source: path, Destination: volume.Path, Volume: true,
			ReadOnly: volume.ReadOnly || volume.Snapshot != nil})
	}
	labels := make(map[string]string, len(create.Labels)+1)
	for key, value := range create.Labels {
		labels[key] = value
	}
	labels[LabelVolumes] = strings.Join(names, ",")
	create.Labels = labels
	if err := w.Runtime.Create(ctx, create); err != nil {
		return errors.Join(err, w.release(ctx, create.ID))
	}
	return nil
}

// stage stages a volume, or the snapshot of it the mount names, and answers the name it is staged and counted by.
func (w *withVolumes) stage(ctx context.Context, volume v1.VolumeMount, user *v1.ContainerUser) (string, string,
	error) {
	if volume.Snapshot != nil {
		path, err := w.volumes.StageSnapshot(ctx, *volume.Snapshot)
		return *volume.Snapshot, path, err
	}
	path, err := w.volumes.Stage(ctx, volume.Volume, user)
	return volume.Volume, path, err
}

// Remove removes the container, then unstages the volumes no other container binds.
func (w *withVolumes) Remove(ctx context.Context, id string) error {
	if err := w.Runtime.Remove(ctx, id); err != nil {
		return err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if err := w.load(ctx); err != nil {
		return err
	}
	return w.release(ctx, id)
}

func (w *withVolumes) use(volume, id string) {
	if w.users[volume] == nil {
		w.users[volume] = map[string]bool{}
	}
	w.users[volume][id] = true
}

// release drops the container from its volumes' users and unstages each volume left without one.
func (w *withVolumes) release(ctx context.Context, id string) error {
	var failures []error
	for _, volume := range slices.Sorted(maps.Keys(w.users)) {
		users := w.users[volume]
		if !users[id] {
			continue
		}
		delete(users, id)
		if len(users) > 0 {
			continue
		}
		delete(w.users, volume)
		if err := w.volumes.Unstage(ctx, volume); err != nil {
			failures = append(failures, fmt.Errorf("unmounting the volume %s: %w", volume, err))
		}
	}
	return errors.Join(failures...)
}

// load counts each volume's users from the containers' labels once, then unstages the staged volumes no container
// binds: those a container removed while the Agent was down left behind.
func (w *withVolumes) load(ctx context.Context) error {
	if w.loaded || w.volumes == nil {
		return nil
	}
	containers, err := w.Runtime.List(ctx)
	if err != nil {
		return err
	}
	for _, container := range containers {
		for volume := range strings.SplitSeq(container.Labels[LabelVolumes], ",") {
			if volume != "" {
				w.use(volume, container.ID)
			}
		}
	}
	staged, err := w.volumes.Staged(ctx)
	if err != nil {
		return err
	}
	for _, volume := range staged {
		if len(w.users[volume]) > 0 {
			continue
		}
		if err := w.volumes.Unstage(ctx, volume); err != nil {
			slog.Warn("a volume no container binds stays mounted", "volume", volume, "error", err)
		}
	}
	w.loaded = true
	return nil
}
