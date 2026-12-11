package volumes

import (
	"context"
	"log/slog"
)

// Opened closes when the volume filesystem is next mounted and open, which Watch sees: a container whose volumes
// could not be staged before then starts at once (runtime.Volumes).
func (i *Images) Opened() <-chan struct{} {
	i.mu.Lock()
	defer i.mu.Unlock()
	if i.opened == nil {
		i.opened = make(chan struct{})
	}
	return i.opened
}

// Watch opens the volume filesystem as soon as it is mounted, such as by the retry of a unit that failed at boot,
// tells those that wait for it (Opened) and asks for a storage report. It ends with ctx.
func (i *Images) Watch(ctx context.Context) {
	open, failure := "", ""
	look := func() {
		mounted, err := i.Volumes.mountedNumber()
		if err != nil || mounted == open {
			return
		}
		if mounted != "" {
			if _, err := i.Store(ctx); err != nil {
				// The next look tries again.
				if err.Error() != failure {
					slog.Warn("the volume filesystem is mounted but does not open", "error", err)
				}
				failure = err.Error()
				return
			}
			i.announce()
		}
		open, failure = mounted, ""
	}
	if err := i.Volumes.Host.WatchMounts(ctx, look); err != nil && ctx.Err() == nil {
		slog.Error("the mounts cannot be watched: Apps with volumes wait for their next retry", "error", err)
	}
}

func (i *Images) announce() {
	i.mu.Lock()
	if i.opened != nil {
		close(i.opened)
	}
	i.opened = make(chan struct{})
	i.mu.Unlock()
	i.Changed()
}
