package volumes

import (
	"context"
	"errors"
	"log/slog"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

const (
	// growthEvery is short because a fast disk writes over a GiB a second, all a small volume has.
	growthEvery = 200 * time.Millisecond
	// speedOver is how long a volume's writes are measured over. A database writes in bursts, and one burst read as its
	// speed would promise the volume several times what it holds.
	speedOver = time.Second
	// smallestFree is the free space a small volume grows at.
	smallestFree = 512 << 20
	// growthRetry is how long a volume its Server had no room to grow waits for the next try.
	growthRetry = time.Minute
	trimEvery   = time.Hour
)

// Growth grows the volumes that may grow before they are full, while their containers write, and gives their Server
// what was deleted in them. It is the Agent's and not the control plane's: an import fills a small volume in seconds.
type Growth struct {
	Images *Images
	// Limits are the volumes that may grow, each with its largest size: the applied document's.
	Limits func() []v1.VolumeLimit
	Now    func() time.Time

	looks map[string][]look
	retry map[string]time.Time
}

// look is how much of a volume was free at a time.
type look struct {
	at   time.Time
	free int64
}

// bytesPerSecond is how fast the volume filled since the first of its looks, over speedOver at least.
func bytesPerSecond(looks []look) int64 {
	if len(looks) == 0 {
		return 0
	}
	first, last := looks[0], looks[len(looks)-1]
	return int64(float64(max(first.free-last.free, 0)) / max(last.at.Sub(first.at), speedOver).Seconds())
}

// recent are the looks of the last speedOver, with the one before them, which their speed is measured from.
func recent(looks []look, now time.Time) []look {
	for len(looks) > 1 && now.Sub(looks[1].at) >= speedOver {
		looks = looks[1:]
	}
	return looks
}

// Run looks at them until ctx ends.
func (g *Growth) Run(ctx context.Context) {
	ticker, trims := time.NewTicker(growthEvery), time.NewTicker(trimEvery)
	defer ticker.Stop()
	defer trims.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			g.Pass(ctx)
		case <-trims.C:
			g.trim(ctx)
		}
	}
}

func (g *Growth) trim(ctx context.Context) {
	store, err := g.Images.Store(ctx)
	if err == nil {
		err = store.Trim(ctx)
	}
	if err != nil && ctx.Err() == nil {
		slog.Warn("volumes did not give back what was deleted in them", "error", err)
	}
	g.Images.Changed()
}

// Pass grows each volume that needs it once.
func (g *Growth) Pass(ctx context.Context) {
	limits := g.Limits()
	if len(limits) == 0 {
		return
	}
	// Before the volume filesystem is mounted there is nothing to grow, and the storage report says why.
	store, err := g.Images.Store(ctx)
	if err != nil {
		return
	}
	now := g.Now()
	looks, retry := make(map[string][]look, len(limits)), map[string]time.Time{}
	for _, limit := range limits {
		fill, mounted, err := store.Fill(limit.Volume)
		if err != nil || !mounted {
			continue
		}
		looks[limit.Volume] = recent(append(g.looks[limit.Volume], look{now, fill.FreeBytes}), now)
		size := nextVolumeSize(fill, bytesPerSecond(looks[limit.Volume]), limit.MaxBytes)
		if size == fill.SizeBytes {
			continue
		}
		if until := g.retry[limit.Volume]; now.Before(until) {
			retry[limit.Volume] = until
			continue
		}
		grown, err := grow(ctx, store, limit.Volume, fill.SizeBytes, size)
		if err != nil {
			slog.Warn("a volume did not grow", "volume", limit.Volume, "error", err)
			retry[limit.Volume] = g.Now().Add(growthRetry)
			continue
		}
		slog.Info("a volume grew before it was full", "volume", limit.Volume, "from", Gibs(fill.SizeBytes), "to",
			Gibs(grown.SizeBytes))
		delete(looks, limit.Volume)
		g.Images.Changed()
	}
	g.looks, g.retry = looks, retry
}

// grow grows a volume from a size to another, or to what its Server has room for when that is less.
func grow(ctx context.Context, store *image.Store, volume string, from, size int64) (image.Volume, error) {
	grown, err := store.ResizeVolume(ctx, volume, size)
	if !errors.Is(err, image.ErrNoRoom) {
		return grown, err
	}
	largest, roomErr := store.LargestSize(volume)
	if roomErr != nil || largest <= from {
		return grown, errors.Join(err, roomErr)
	}
	return store.ResizeVolume(ctx, volume, largest)
}

// nextVolumeSize is half as large again, at least a GiB more, once under a fifth of the volume or 512 MiB is free, or
// it fills so fast that the rest lasts under four seconds; the size it has otherwise, and at its largest size. The
// fifth is of the mounted filesystem, which a resize under way has not grown to the image's size yet.
func nextVolumeSize(fill image.Fill, perSecond, limit int64) int64 {
	if fill.FreeBytes >= max((fill.UsedBytes+fill.FreeBytes)/5, smallestFree, 4*perSecond) {
		return fill.SizeBytes
	}
	step := max(fill.SizeBytes/2, 4*perSecond, GiB)
	return max(min((fill.SizeBytes+step+GiB-1)/GiB*GiB, limit), fill.SizeBytes)
}
