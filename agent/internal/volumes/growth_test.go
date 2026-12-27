package volumes

import (
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

func TestTheNextSizeOfAVolume(t *testing.T) {
	for name, test := range map[string]struct {
		size, free, perSecond, limit, want int64
	}{
		"room enough":                {2 * GiB, GiB, 0, 100 * GiB, 2 * GiB},
		"nearly full":                {2 * GiB, GiB / 3, 0, 100 * GiB, 3 * GiB},
		"half as large again":        {20 * GiB, 3 * GiB, 0, 100 * GiB, 30 * GiB},
		"filling fast":               {10 * GiB, 5 * GiB, 2 * GiB, 100 * GiB, 18 * GiB},
		"up to its largest size":     {80 * GiB, GiB, 0, 100 * GiB, 100 * GiB},
		"at its largest size":        {100 * GiB, GiB, 0, 100 * GiB, 100 * GiB},
		"past a largest size set":    {100 * GiB, GiB, 0, 50 * GiB, 100 * GiB},
		"a size that is no whole GB": {2*GiB + 5<<20, GiB / 4, 0, 100 * GiB, 4 * GiB},
	} {
		t.Run(name, func(t *testing.T) {
			fill := image.Fill{SizeBytes: test.size, UsedBytes: test.size - test.free, FreeBytes: test.free}
			if got := nextVolumeSize(fill, test.perSecond, test.limit); got != test.want {
				t.Fatalf("%s, want %s", Gibs(got), Gibs(test.want))
			}
		})
	}
}

func TestAResizeUnderWayIsNoFullVolume(t *testing.T) {
	fill := image.Fill{SizeBytes: 30 * GiB, UsedBytes: GiB, FreeBytes: GiB}
	if got := nextVolumeSize(fill, 0, 100*GiB); got != fill.SizeBytes {
		t.Fatalf("grows to %s", Gibs(got))
	}
}

func TestABurstIsNoSpeed(t *testing.T) {
	start := time.Now()
	at := func(ms int, free int64) look { return look{start.Add(time.Duration(ms) * time.Millisecond), free} }
	fill := func(looks ...look) (kept []look) {
		for _, each := range looks {
			kept = recent(append(kept, each), each.at)
		}
		return kept
	}
	for name, test := range map[string]struct {
		looks []look
		want  int64
	}{
		"one look":                    {fill(at(0, 4*GiB)), 0},
		"half a GiB at once":          {fill(at(0, 4*GiB), at(200, 4*GiB-GiB/2)), GiB / 2},
		"a GiB in every half second":  {fill(at(0, 9*GiB), at(500, 8*GiB), at(1000, 7*GiB), at(1500, 6*GiB)), 2 * GiB},
		"a burst over a second ago":   {fill(at(0, 4*GiB), at(200, 3*GiB), at(1200, 3*GiB)), 0},
		"files deleted, none written": {fill(at(0, GiB), at(200, 3*GiB)), 0},
	} {
		if got := bytesPerSecond(test.looks); got != test.want {
			t.Errorf("%s: %s a second, want %s", name, Gibs(got), Gibs(test.want))
		}
	}
}
