//go:build integration && linux

package volumes

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

// kept is a volume filesystem on a root of 80 GiB, its image store and its keeper.
func kept(t *testing.T) (Volumes, *image.Store, *Keeper) {
	t.Helper()
	// These tests write several GiB: a full disk below them reads like a room the keeper did not keep.
	if free := space(t, "/var/tmp").FreeBytes; free < 16*GiB {
		t.Fatalf("/var/tmp has %s free, and this test needs 16 GiB", Gibs(free))
	}
	volumes := sizedRoot(t, "80G")
	if _, err := volumes.Make(context.Background(), Choice{}); err != nil {
		t.Fatal(err)
	}
	run := func(ctx context.Context, name string, args ...string) ([]byte, error) {
		return volumes.Host.Run(ctx, name, args...)
	}
	store, err := image.Open(image.Config{Root: volumes.Paths.Mount, Staging: filepath.Join(volumes.Paths.Root, "staging"),
		Host: run, Space: func() (int64, int64, error) {
			room, err := volumes.Space()
			return room.SizeBytes, room.FreeBytes, err
		}})
	if err != nil {
		t.Fatal(err)
	}
	return volumes, store, &Keeper{Volumes: volumes, Grow: run, Now: time.Now}
}

// settled passes until a pass changes nothing.
func settled(t *testing.T, volumes Volumes, keeper *Keeper) {
	t.Helper()
	for range 100 {
		before, _ := volumes.HeldBytes()
		size := sizeOf(t, volumes.Paths.LoopFile)
		if err := keeper.Pass(context.Background()); err != nil {
			t.Fatal(err)
		}
		after, _ := volumes.HeldBytes()
		if before == after && size == sizeOf(t, volumes.Paths.LoopFile) {
			return
		}
	}
	t.Fatal("the keeper never settles")
}

func sizeOf(t *testing.T, path string) int64 {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Size()
}

func taken(t *testing.T, volumes Volumes) int64 {
	t.Helper()
	allocated, err := volumes.Host.AllocatedBytes(volumes.Paths.LoopFile)
	if err != nil {
		t.Fatal(err)
	}
	return allocated
}

// checkBacked fails when the loop file has a hole outside the held file's blocks, where a Volume's write could find
// the root full.
func checkBacked(t *testing.T, volumes Volumes) {
	t.Helper()
	extents := []image.Extent{}
	for path, physical := range map[string]bool{volumes.heldPath(): true, volumes.Paths.LoopFile: false} {
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		reserved, err := image.Reserved(file)
		if err := errors.Join(err, file.Close()); err != nil {
			t.Fatal(err)
		}
		for _, extent := range reserved {
			if physical {
				extent.Offset = extent.Physical
			}
			extents = append(extents, extent)
		}
	}
	slices.SortFunc(extents, func(a, b image.Extent) int { return cmp.Compare(a.Offset, b.Offset) })
	next := int64(0)
	for _, extent := range extents {
		if extent.Offset > next {
			t.Fatalf("%d bytes at %d are neither held nor on the root's disk", extent.Offset-next, next)
		}
		next = max(next, extent.Offset+extent.Length)
	}
	if size := sizeOf(t, volumes.Paths.LoopFile); next < size {
		t.Fatalf("the last %d bytes are neither held nor on the root's disk", size-next)
	}
}

// writer fills a file with blocks that name their place and round, each fsynced now and then as a database does.
type writer struct {
	file  *os.File
	seed  uint64
	bytes int64
}

const written = 1 << 20

func (w *writer) block(index int64) []byte {
	random := rand.New(rand.NewPCG(w.seed, uint64(index)))
	block := make([]byte, 0, written)
	pattern := fmt.Appendf(nil, "%d/%d/%d;", w.seed, index, random.Uint64())
	for len(block) < written {
		block = append(block, pattern...)
	}
	return block[:written]
}

func (w *writer) fill(blocks int64) error {
	for index := range blocks {
		if _, err := w.file.WriteAt(w.block(index), index*written); err != nil {
			return err
		}
		if index%64 == 63 {
			if err := w.file.Sync(); err != nil {
				return err
			}
		}
	}
	w.bytes = blocks * written
	return w.file.Sync()
}

func (w *writer) check(t *testing.T) {
	t.Helper()
	if err := unix.Fadvise(int(w.file.Fd()), 0, 0, unix.FADV_DONTNEED); err != nil {
		t.Fatal(err)
	}
	got := make([]byte, written)
	for index := range w.bytes / written {
		if _, err := w.file.ReadAt(got, index*written); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, w.block(index)) {
			t.Fatalf("block %d of %s is not what was written", index, w.file.Name())
		}
	}
}

func stagedWriter(t *testing.T, store *image.Store, volume string, seed uint64) *writer {
	t.Helper()
	ctx := context.Background()
	if _, err := store.CreateVolume(ctx, volume, image.Size{Required: 20 * GiB}, image.Source{}, image.Format{}); err != nil {
		t.Fatal(err)
	}
	path, err := store.Stage(ctx, volume, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Unstage(ctx, volume) })
	file, err := os.Create(filepath.Join(path, "data"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	return &writer{file: file, seed: seed}
}

// A Volume written as fast as the disk takes it never sees an error while the keeper takes room for it, what other
// Volumes hold stays as it was, and what a deleted Volume held goes back to the root.
func TestTheKeeperNeverLetsAWriteFindTheRootFull(t *testing.T) {
	volumes, store, keeper := kept(t)
	full := taken(t, volumes)
	quiet := stagedWriter(t, store, "quiet", 1)
	if err := quiet.fill(300); err != nil {
		t.Fatal(err)
	}
	settled(t, volumes, keeper)
	checkBacked(t, volumes)
	t.Logf("an almost empty volume filesystem takes %s instead of %s", Gibs(taken(t, volumes)), Gibs(full))
	if taken(t, volumes) > 9*GiB {
		t.Fatal("the root did not get the unused room back")
	}

	busy := stagedWriter(t, store, "busy", 2)
	done := make(chan error, 1)
	go func() { done <- busy.fill(5 * 1024) }()
	for writing := true; writing; {
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("a write failed: %v", err)
			}
			writing = false
		case <-time.After(250 * time.Millisecond):
		}
		if err := keeper.Pass(context.Background()); err != nil {
			t.Fatal(err)
		}
		checkBacked(t, volumes)
	}
	settled(t, volumes, keeper)
	t.Logf("with 5 GiB more in Volumes it takes %s", Gibs(taken(t, volumes)))
	quiet.check(t)
	busy.check(t)

	_ = busy.file.Close()
	if err := errors.Join(store.Unstage(context.Background(), "busy"),
		store.DeleteVolume(context.Background(), "busy")); err != nil {
		t.Fatal(err)
	}
	// XFS frees a deleted file's blocks in the background, and counts them as used until then.
	for deadline := time.After(30 * time.Second); taken(t, volumes) > 9*GiB; {
		select {
		case <-deadline:
			t.Fatalf("a deleted Volume's room stays taken: %s", Gibs(taken(t, volumes)))
		case <-time.After(250 * time.Millisecond):
		}
		settled(t, volumes, keeper)
	}
	checkBacked(t, volumes)
	quiet.check(t)
}

// The customer grows the Server's disk while a Volume is written.
func TestTheVolumeFilesystemGrowsWithItsDiskUnderWrites(t *testing.T) {
	volumes, store, keeper := kept(t)
	busy := stagedWriter(t, store, "busy", 3)
	settled(t, volumes, keeper)
	before, err := volumes.Space()
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- busy.fill(1024) }()

	root := volumes.Paths.Root
	sh(t, fmt.Sprintf("truncate -s 120G %s/root.img && losetup --set-capacity $(findmnt -no SOURCE %s) && "+
		"resize2fs $(findmnt -no SOURCE %s) 2>&1", filepath.Dir(root), root, root))
	settled(t, volumes, keeper)
	if err := <-done; err != nil {
		t.Fatalf("a write failed while the filesystem grew: %v", err)
	}
	checkBacked(t, volumes)
	busy.check(t)
	after, err := volumes.Space()
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("Volumes may fill %s, were %s; the loop file takes %s", Gibs(after.SizeBytes), Gibs(before.SizeBytes),
		Gibs(taken(t, volumes)))
	if after.SizeBytes < before.SizeBytes+25*GiB {
		t.Fatal("the Volumes did not get the new disk")
	}
}

// An Agent that died between two steps, and a trim from outside, leave holes the next start fills.
func TestAStartSettlesWhatWasLeftHalfDone(t *testing.T) {
	volumes, store, keeper := kept(t)
	quiet := stagedWriter(t, store, "quiet", 4)
	if err := quiet.fill(100); err != nil {
		t.Fatal(err)
	}
	settled(t, volumes, keeper)
	held, err := volumes.HeldBytes()
	if err != nil {
		t.Fatal(err)
	}
	// The held file grew and the Agent died before its blocks left the loop file; the other way round, a released
	// range whose blocks were never taken back.
	sh(t, fmt.Sprintf("fallocate -o %d -l 1G %s && sync", held, volumes.heldPath()))
	sh(t, fmt.Sprintf("truncate -s %d %s && sync", held-2*GiB, volumes.heldPath()))

	next := &Keeper{Volumes: volumes, Grow: keeper.Grow, Now: time.Now}
	if err := next.Pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	checkBacked(t, volumes)
	quiet.check(t)
}
