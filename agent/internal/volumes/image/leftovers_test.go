package image

import (
	"errors"
	"os"
	"syscall"
	"testing"
	"time"
)

func openStore(t *testing.T, root string) *Store {
	t.Helper()
	store, err := Open(Config{Root: root})
	if err != nil {
		t.Fatal(err)
	}
	return store
}

func writeSized(t *testing.T, path string, size int64) {
	t.Helper()
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, size); err != nil {
		t.Fatal(err)
	}
}

func exists(t *testing.T, path string) bool {
	t.Helper()
	_, err := os.Stat(path)
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return err == nil
}

func TestAnAgentRemovesTheUnfinishedImagesAKilledOneLeft(t *testing.T) {
	root := t.TempDir()
	files := openStore(t, root).files
	leftovers := []string{files.volumeImage("vol-1") + ".tmp", files.volumeImage("vol-1") + ".tmp.proto",
		files.volumeImage("vol-2") + ".tmp.proto", files.snapshotImage("snapshot-1") + ".tmp",
		files.snapshotImage("snapshot-unrecorded")}
	kept := []string{files.volumeImage("vol-3"), files.snapshotImage("snapshot-2"), files.orphanImage("vol-4"),
		files.returnedImage("vol-5")}
	for _, path := range append(append([]string{}, leftovers...), kept...) {
		writeSized(t, path, gib)
	}
	if err := writeRecord(files.snapshotRecord("snapshot-2"), Snapshot{Name: "snapshot-2"}); err != nil {
		t.Fatal(err)
	}
	openStore(t, root)
	for _, path := range leftovers {
		if exists(t, path) {
			t.Errorf("%s stays", path)
		}
	}
	for _, path := range kept {
		if !exists(t, path) {
			t.Errorf("%s was removed", path)
		}
	}
}

func TestRoomIsJudgedWithoutLeftoversButWithAnImageStillBeingWritten(t *testing.T) {
	root := t.TempDir()
	store := openStore(t, root)
	leftover, written := store.files.snapshotImage("a")+".tmp", store.files.volumeImage("b")+".tmp"
	writeSized(t, leftover, 2*gib)
	writeSized(t, written, 3*gib)
	writer, err := os.Open(written)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Flock(int(writer.Fd()), syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	if allocated, err := store.allocated(); err != nil || allocated != 3*gib {
		t.Errorf("allocated %d while an image is written, %v", allocated, err)
	}
	if exists(t, leftover) || !exists(t, written) {
		t.Errorf("the leftover stays: %v, the image being written stays: %v", exists(t, leftover), exists(t, written))
	}
	writer.Close()
	if allocated, err := store.allocated(); err != nil || allocated != 0 || exists(t, written) {
		t.Errorf("allocated %d once its writer was gone, %v", allocated, err)
	}
}

func TestAnImageWithoutItsRecordCountsAsUsed(t *testing.T) {
	store := openStore(t, t.TempDir())
	writeSized(t, store.files.volumeImage("vol-1"), gib)
	writeSized(t, store.files.returnedImage("vol-2"), 2*gib)
	writeSized(t, store.files.volumeImage("vol-3"), 4*gib)
	record := Volume{Name: "vol-3", SizeBytes: 4 * gib, Created: time.Now()}
	if err := writeRecord(store.files.volumeRecord("vol-3"), record); err != nil {
		t.Fatal(err)
	}
	if allocated, err := store.allocated(); err != nil || allocated != 7*gib {
		t.Errorf("allocated %d, %v", allocated, err)
	}
}

// `fastploy-agent repair` opens the store of a Server whose Agent is writing an image.
func TestAnotherProcessKeepsAnImageUntilItsRecordIsWritten(t *testing.T) {
	root := t.TempDir()
	writer := openStore(t, root)
	image := writer.files.snapshotImage("snapshot-1")
	opened := func(path string) {
		other := openStore(t, root)
		if !exists(t, path) {
			t.Errorf("%s was removed while it was written", path)
		}
		if err := removeUnlocked(path); !errors.Is(err, errBeingWritten) {
			t.Errorf("another process took it: %v", err)
		}
		if left, err := other.clearLeftovers(); err != nil || left != gib {
			t.Errorf("counted %d, %v", left, err)
		}
	}
	err := writer.writeImage(image, func(temporary string) error {
		if err := os.Truncate(temporary, gib); err != nil {
			return err
		}
		opened(temporary)
		return nil
	}, func() error {
		opened(image)
		return writeRecord(writer.files.snapshotRecord("snapshot-1"), Snapshot{Name: "snapshot-1"})
	})
	if err != nil {
		t.Fatal(err)
	}
	if openStore(t, root); !exists(t, image) {
		t.Error("a snapshot with its record was removed")
	}
}

func TestAFailedImageLeavesNothing(t *testing.T) {
	store := openStore(t, t.TempDir())
	image := store.files.volumeImage("vol-1")
	failed := errors.New("mkfs.xfs failed")
	err := store.writeImage(image, func(string) error { return failed }, func() error {
		t.Error("recorded an image that failed")
		return nil
	})
	if !errors.Is(err, failed) || exists(t, image) || exists(t, image+".tmp") {
		t.Errorf("%v", err)
	}
}
