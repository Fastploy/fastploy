package volumes

import (
	"context"
	"log/slog"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

const (
	// growthEvery is short because a fast disk writes over a GiB a second, all a small volume has.
	growthEvery = 200 * time.Millisecond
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

	free   map[string]int64
	looked time.Time
	retry  map[string]time.Time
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
	free, retry := make(map[string]int64, len(limits)), map[string]time.Time{}
	for _, limit := range limits {
		fill, mounted, err := store.Fill(limit.Volume)
		if err != nil || !mounted {
			continue
		}
		free[limit.Volume] = fill.FreeBytes
		perSecond := int64(0)
		if before, known := g.free[limit.Volume]; known && now.After(g.looked) {
			perSecond = int64(float64(max(before-fill.FreeBytes, 0)) / now.Sub(g.looked).Seconds())
		}
		size := nextVolumeSize(fill, perSecond, limit.MaxBytes)
		if size == fill.SizeBytes {
			continue
		}
		if until := g.retry[limit.Volume]; now.Before(until) {
			retry[limit.Volume] = until
			continue
		}
		if _, err := store.ResizeVolume(ctx, limit.Volume, size); err != nil {
			slog.Warn("a volume did not grow", "volume", limit.Volume, "error", err)
			retry[limit.Volume] = g.Now().Add(growthRetry)
			continue
		}
		slog.Info("a volume grew before it was full", "volume", limit.Volume, "from", Gibs(fill.SizeBytes), "to",
			Gibs(size))
		g.Images.Changed()
	}
	g.free, g.looked, g.retry = free, now, retry
}

// nextVolumeSize is half as large again, at least a GiB more, once under a fifth of the volume or 512 MiB is free, or
// it fills so fast that the rest lasts under four seconds; the size it has otherwise, and at its largest size.
func nextVolumeSize(fill image.Fill, perSecond, limit int64) int64 {
	if fill.FreeBytes >= max(fill.SizeBytes/5, smallestFree, 4*perSecond) {
		return fill.SizeBytes
	}
	step := max(fill.SizeBytes/2, 4*perSecond, GiB)
	return max(min((fill.SizeBytes+step+GiB-1)/GiB*GiB, limit), fill.SizeBytes)
}
