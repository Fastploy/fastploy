package image

import (
	"math/rand/v2"
	"slices"
	"testing"
)

func TestChangesAreTheBlocksTwoCopiesDoNotShare(t *testing.T) {
	before := []Extent{{0, 1000, 100}, {200, 1200, 100}, {400, 5000, 50}}
	for name, test := range map[string]struct {
		before, after []Extent
		want          []Range
	}{
		"a first copy":        {nil, before, []Range{{0, 100, false}, {200, 100, false}, {400, 50, false}}},
		"nothing written":     {before, before, nil},
		"the same, split up":  {before, []Extent{{0, 1000, 40}, {40, 1040, 60}, {200, 1200, 100}, {400, 5000, 50}}, nil},
		"a block rewritten":   {before, []Extent{{0, 1000, 40}, {40, 9000, 10}, {50, 1050, 50}, {200, 1200, 100}, {400, 5000, 50}}, []Range{{40, 10, false}}},
		"a hole filled":       {before, []Extent{{0, 1000, 100}, {100, 9000, 100}, {200, 1200, 100}, {400, 5000, 50}}, []Range{{100, 100, false}}},
		"a file deleted":      {before, []Extent{{0, 1000, 100}, {400, 5000, 50}}, []Range{{200, 100, true}}},
		"everything deleted":  {before, nil, []Range{{0, 100, true}, {200, 100, true}, {400, 50, true}}},
		"moved by one offset": {[]Extent{{0, 1000, 100}}, []Extent{{0, 1001, 100}}, []Range{{0, 100, false}}},
	} {
		t.Run(name, func(t *testing.T) {
			if got := Changes(test.before, test.after); !slices.Equal(got, test.want) {
				t.Fatalf("got %v, want %v", got, test.want)
			}
		})
	}
	if got := Bytes([]Range{{0, 10, false}, {10, 90, true}, {100, 5, false}}); got != 15 {
		t.Fatalf("%d bytes to read", got)
	}
}

// Against a model of the filesystem: every block is a number no other block had while both copies exist, 0 a hole.
func TestApplyingTheChangesMakesTheLaterCopy(t *testing.T) {
	random := rand.New(rand.NewPCG(1, 2))
	for range 2000 {
		size := 1 + random.IntN(40)
		first, later := make([]int64, size), make([]int64, size)
		next := int64(1)
		for block := range first {
			if random.IntN(3) > 0 {
				first[block], next = next, next+1+int64(random.IntN(2))
			}
			later[block] = first[block]
		}
		for range random.IntN(6) {
			block := random.IntN(size)
			later[block], next = next, next+1
			if random.IntN(3) == 0 {
				later[block] = 0
			}
		}
		target := slices.Clone(first)
		for _, change := range Changes(blockExtents(first), blockExtents(later)) {
			for block := change.Offset; block < change.Offset+change.Length; block++ {
				target[block] = later[block]
				if change.Zero != (later[block] == 0) {
					t.Fatalf("block %d of %v is told as zero=%v", block, later, change.Zero)
				}
			}
		}
		if !slices.Equal(target, later) {
			t.Fatalf("%v became %v, not %v", first, target, later)
		}
	}
}

func blockExtents(blocks []int64) []Extent {
	var extents []Extent
	for offset, physical := range blocks {
		if physical == 0 {
			continue
		}
		last := len(extents) - 1
		if last >= 0 && extents[last].Offset+extents[last].Length == int64(offset) &&
			extents[last].Physical+extents[last].Length == physical {
			extents[last].Length++
			continue
		}
		extents = append(extents, Extent{Offset: int64(offset), Physical: physical, Length: 1})
	}
	return extents
}
