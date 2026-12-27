package image

import "slices"

// Extent is a run of a file's written blocks: where it is in the file and on the filesystem. A hole, or blocks allocated
// but never written, read as zeros and are in no extent.
type Extent struct{ Offset, Physical, Length int64 }

// Range is a run of a file whose content differs from an earlier copy's; Zero is one that now reads as zeros.
type Range struct {
	Offset, Length int64
	Zero           bool
}

// Changes are the ranges of a file that differ between two of its reflink copies, in order, from their extents alone:
// blocks both share hold the same bytes, since a write to a shared block goes to a new one. Both copies must still
// exist, or the filesystem could have given a freed block to other bytes. No earlier extents answer every written range.
func Changes(before, after []Extent) []Range {
	var changes []Range
	add := func(offset, end int64, zero bool) {
		if end <= offset {
			return
		}
		if last := len(changes) - 1; last >= 0 && changes[last].Zero == zero &&
			changes[last].Offset+changes[last].Length == offset {
			changes[last].Length += end - offset
			return
		}
		changes = append(changes, Range{Offset: offset, Length: end - offset, Zero: zero})
	}
	bounds := boundaries(before, after)
	old, now := cursor{extents: before}, cursor{extents: after}
	for index := 0; index+1 < len(bounds); index++ {
		offset, end := bounds[index], bounds[index+1]
		was, had := old.at(offset)
		is, has := now.at(offset)
		switch {
		case has && (!had || was != is):
			add(offset, end, false)
		case had && !has:
			add(offset, end, true)
		}
	}
	return changes
}

// boundaries are every offset where either file's mapping starts or ends, once each, in order: between two of them both
// map one way.
func boundaries(lists ...[]Extent) []int64 {
	var bounds []int64
	for _, extents := range lists {
		for _, extent := range extents {
			bounds = append(bounds, extent.Offset, extent.Offset+extent.Length)
		}
	}
	slices.Sort(bounds)
	return slices.Compact(bounds)
}

// cursor finds the physical address behind rising offsets.
type cursor struct {
	extents []Extent
	next    int
}

func (c *cursor) at(offset int64) (physical int64, written bool) {
	for c.next < len(c.extents) && c.extents[c.next].Offset+c.extents[c.next].Length <= offset {
		c.next++
	}
	if c.next == len(c.extents) || c.extents[c.next].Offset > offset {
		return 0, false
	}
	return c.extents[c.next].Physical + offset - c.extents[c.next].Offset, true
}

// Bytes is what the ranges hold that must be read; zeros are not.
func Bytes(ranges []Range) int64 {
	var sum int64
	for _, each := range ranges {
		if !each.Zero {
			sum += each.Length
		}
	}
	return sum
}
