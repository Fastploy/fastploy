package image

import (
	"errors"
	"testing"
)

func TestVolumeSize(t *testing.T) {
	tests := []struct {
		name            string
		required, limit int64
		floor           int64
		want            int64
		wantOutOfRange  bool
	}{
		{name: "no range takes the default", want: gib},
		{name: "exact MiB", required: 2 * gib, want: 2 * gib},
		{name: "rounded up to a MiB", required: gib + 1, want: gib + mib},
		{name: "raised to the XFS minimum", required: 1, want: minVolumeBytes},
		{name: "limit only, under the default", limit: 512 * mib, want: 512 * mib},
		{name: "limit only, over the default", limit: 10 * gib, want: gib},
		{name: "limit equal to required", required: 2 * gib, limit: 2 * gib, want: 2 * gib},
		{name: "required over limit", required: 3 * gib, limit: 2 * gib, wantOutOfRange: true},
		{name: "rounding passes the limit", required: gib + 1, limit: gib + 2, wantOutOfRange: true},
		{name: "limit under the XFS minimum", limit: 100 * mib, wantOutOfRange: true},
		{name: "negative", required: -1, wantOutOfRange: true},
		{name: "clone without a size takes the source's", floor: 5 * gib, want: 5 * gib},
		{name: "clone grown", required: 6 * gib, floor: 5 * gib, want: 6 * gib},
		{name: "clone never shrinks", required: 4 * gib, floor: 5 * gib, wantOutOfRange: true},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := volumeSize(Size{Required: test.required, Limit: test.limit}, test.floor)
			if test.wantOutOfRange {
				if !errors.Is(err, ErrOutOfRange) {
					t.Fatalf("volumeSize = %d, %v; want OUT_OF_RANGE", got, err)
				}
				return
			}
			if err != nil || got != test.want {
				t.Fatalf("volumeSize = %d, %v; want %d", got, err, test.want)
			}
			if got%4096 != 0 {
				t.Fatalf("size %d is not a whole number of 4096-byte sectors", got)
			}
		})
	}
}

func TestSpaceRules(t *testing.T) {
	if !fits(100*gib, 90*gib, 10*gib) || fits(100*gib, 90*gib, 10*gib+1) {
		t.Error("fits must allow exactly the filesystem's size and nothing more")
	}
	if availableBytes(100*gib, 30*gib) != 70*gib || availableBytes(100*gib, 120*gib) != 0 {
		t.Error("availableBytes must subtract the volumes and never go negative")
	}
	if !snapshotRoom(100, 20) || snapshotRoom(100, 19) || snapshotRoom(0, 0) {
		t.Error("snapshotRoom must ask for at least 20% physically free")
	}
}
