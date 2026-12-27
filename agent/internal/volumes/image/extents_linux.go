package image

import (
	"fmt"
	"os"
	"unsafe"

	"golang.org/x/sys/unix"
)

// FS_IOC_FIEMAP and its structures, from linux/fiemap.h; x/sys does not name them.
const (
	ioctlFiemap     = 0xC020660B
	fiemapSync      = 0x1
	extentLast      = 0x1
	extentUnwritten = 0x800
	// extentUnusable are the kinds whose physical address says nothing about their content: unknown, still in memory,
	// encoded, encrypted, unaligned, inline and tail-packed. XFS answers none of them for a synced file.
	extentUnusable = 0x2 | 0x4 | 0x8 | 0x80 | 0x100 | 0x200 | 0x400
	extentsPerCall = 1024
)

type fiemapExtent struct {
	logical, physical, length uint64
	_                         [2]uint64
	flags                     uint32
	_                         [3]uint32
}

type fiemapRequest struct {
	start, length                uint64
	flags, mapped, count, unused uint32
	extents                      [extentsPerCall]fiemapExtent
}

// extentsOf is where a file's written blocks are (FIEMAP), once what is still in memory is written out.
func extentsOf(file *os.File) ([]Extent, error) { return mapped(file, extentUnwritten) }

// Reserved is where a file's blocks are, those reserved and never written with them.
func Reserved(file *os.File) ([]Extent, error) { return mapped(file, 0) }

// mapped leaves out the extents with one of the flags in without.
func mapped(file *os.File, without uint32) ([]Extent, error) {
	var extents []Extent
	request := new(fiemapRequest)
	for start := uint64(0); ; {
		request.start, request.length = start, ^uint64(0)-start
		request.flags, request.mapped, request.count = fiemapSync, 0, extentsPerCall
		if _, _, errno := unix.Syscall(unix.SYS_IOCTL, file.Fd(), ioctlFiemap,
			uintptr(unsafe.Pointer(request))); errno != 0 {
			return nil, fmt.Errorf("FIEMAP %s: %w", file.Name(), errno)
		}
		if request.mapped == 0 {
			return extents, nil
		}
		for _, extent := range request.extents[:request.mapped] {
			if extent.flags&extentUnusable != 0 {
				return nil, fmt.Errorf("FIEMAP %s: the extent at %d has flags %#x", file.Name(), extent.logical,
					extent.flags)
			}
			if extent.flags&without == 0 {
				extents = append(extents, Extent{Offset: int64(extent.logical), Physical: int64(extent.physical),
					Length: int64(extent.length)})
			}
			start = extent.logical + extent.length
			if extent.flags&extentLast != 0 {
				return extents, nil
			}
		}
	}
}

// Punch makes a range of a file a hole, which reads as zeros and takes no blocks.
func Punch(file *os.File, offset, length int64) error {
	if err := unix.Fallocate(int(file.Fd()), unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE, offset,
		length); err != nil {
		return fmt.Errorf("making a hole in %s: %w", file.Name(), err)
	}
	return nil
}

// forget drops a range's written-out pages from memory, so a copy does not push out what the Server's databases keep
// there, and what is read next comes from the disk.
func forget(file *os.File, offset, length int64) {
	_ = unix.Fadvise(int(file.Fd()), offset, length, unix.FADV_DONTNEED)
}
