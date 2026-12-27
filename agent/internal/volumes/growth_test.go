package volumes

import (
	"testing"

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
			fill := image.Fill{SizeBytes: test.size, FreeBytes: test.free}
			if got := nextVolumeSize(fill, test.perSecond, test.limit); got != test.want {
				t.Fatalf("%s, want %s", Gibs(got), Gibs(test.want))
			}
		})
	}
}
