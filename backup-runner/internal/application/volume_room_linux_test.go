// SPDX-License-Identifier: Apache-2.0

package application

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/fastploy/fastploy/backup-runner/internal/smallfs"
)

// keepSize is FALLOC_FL_KEEP_SIZE: blocks past a file's end, as XFS reserves them ahead of one that grows.
const keepSize = 1

func TestRoomReservedAheadOfAFileCountsAsFree(t *testing.T) {
	volume := smallfs.New(t, 48)
	file, err := os.Create(filepath.Join(volume, "binlog.000001"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.Write(make([]byte, mebibyte)); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Fallocate(int(file.Fd()), keepSize, 0, 21*mebibyte); err != nil {
		t.Fatal(err)
	}
	bare, err := roomOf(volume)
	if err != nil {
		t.Fatal(err)
	}
	if enough, err := roomFor(volume, bare.free); err != nil || enough.free != bare.free {
		t.Fatalf("%d bytes free, want the %d there are: %v", enough.free, bare.free, err)
	}
	room, err := roomFor(volume, bare.free+1)
	if reserved := room.free - bare.free; err != nil || reserved < 19*mebibyte || reserved > 20*mebibyte {
		t.Fatalf("%d bytes reserved, want the 20 MB past the file's end: %v", reserved, err)
	}
}
