package preflight

import (
	"context"
	"fmt"
	"slices"
	"time"
)

// The measurement is a write-ahead log's pattern, the common fio recipe for it (`fio --rw=write --ioengine=sync
// --fdatasync=1 --bs=2300`) in Go: 2,300-byte writes into a preallocated file, each followed by fdatasync, 1,000 times.
const (
	fsyncWriteBytes = 2300
	fsyncWrites     = 1000
)

// volumeMeasurementBytes is the free space the volume measurement needs: its 2 GiB outer image holding the 1 GiB
// volume, and a GiB to spare.
const volumeMeasurementBytes = 4 * gib

// Fsync is the p99 of 1,000 fdatasync calls after 2,300-byte writes, in microseconds: on the root filesystem, and
// inside a 1 GiB volume image through both loop layers, null when the preflight could not build them.
type Fsync struct {
	RootP99Micros   int64  `json:"rootP99Micros"`
	VolumeP99Micros *int64 `json:"volumeP99Micros"`
}

// measureFsync measures the root filesystem and, where the Server can build them, both loop layers of a volume. It
// never refuses: the numbers go into the preflight step's detail, which the control plane keeps with the install.
func measureFsync(ctx context.Context, host Host, location string) (*Fsync, Check) {
	root, err := host.FsyncRoot(ctx, location)
	if err != nil {
		return nil, passed(CheckFsync, fmt.Sprintf("not measured: %v", err))
	}
	fsync := &Fsync{RootP99Micros: root.P99.Microseconds()}
	value := milliseconds(root.P99) + " on the root filesystem"
	// The two layers take 3 GiB for a moment; an installed Server's loop file may have left less.
	if filesystem, err := host.Filesystem(location); err != nil || filesystem.FreeBytes < volumeMeasurementBytes {
		free := "unknown"
		if err == nil {
			free = gibs(filesystem.FreeBytes)
		}
		return fsync, passed(CheckFsync, value+", not measured inside a volume: "+free+" free, 4 GiB needed")
	}
	volume, err := host.FsyncVolume(ctx, location)
	if err != nil {
		return fsync, passed(CheckFsync, value+fmt.Sprintf(", not measured inside a volume: %v", err))
	}
	inside := volume.P99.Microseconds()
	fsync.VolumeP99Micros = &inside
	return fsync, passed(CheckFsync, value+", "+milliseconds(volume.P99)+" inside a volume")
}

// latencyOf is the distribution of the measured durations, by the nearest-rank method.
func latencyOf(durations []time.Duration) Latency {
	sorted := slices.Sorted(slices.Values(durations))
	rank := func(percent int) time.Duration {
		if len(sorted) == 0 {
			return 0
		}
		index := (percent*len(sorted)+99)/100 - 1
		return sorted[max(index, 0)]
	}
	return Latency{P50: rank(50), P99: rank(99)}
}
