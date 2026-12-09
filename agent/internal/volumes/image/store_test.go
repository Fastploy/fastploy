package image

import (
	"errors"
	"strings"
	"testing"
)

func TestValidNames(t *testing.T) {
	for _, value := range []string{"vol-0f3c2a51-7d7e-4c55-9d43-3a3c2f1b9e10", "a", "snapshot_1.x", strings.Repeat("a", 128)} {
		if err := validName(value); err != nil {
			t.Errorf("validName(%q) = %v", value, err)
		}
	}
	for _, value := range []string{"", ".x", "-x", "a/b", "a b", "../x", strings.Repeat("a", 129)} {
		if validName(value) == nil {
			t.Errorf("validName(%q) accepted", value)
		}
	}
}

func TestLayout(t *testing.T) {
	files := layout{root: "/var/lib/fastploy/volumes"}
	got := []string{
		files.volumeImage("vol-1"), files.snapshotImage("snapshot-1"),
		files.volumeRecord("vol-1"), files.snapshotRecord("snapshot-1"),
	}
	want := []string{
		"/var/lib/fastploy/volumes/v/vol-1.img", "/var/lib/fastploy/volumes/s/snapshot-1.img",
		"/var/lib/fastploy/volumes/meta/v/vol-1.json", "/var/lib/fastploy/volumes/meta/s/snapshot-1.json",
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("path %d = %s, want %s", i, got[i], want[i])
		}
	}
	if unit := thawUnit("vol-1"); unit != "fastploy-thaw-vol-1" {
		t.Errorf("thawUnit = %s", unit)
	}
}

// The records and the refusals need no loop device or XFS: a store on a plain directory refuses what it must before
// it touches an image.
func TestStoreRefusesBeforeItTouchesAnImage(t *testing.T) {
	store, err := Open(Config{Root: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if source := (Source{Snapshot: "s1"}).String(); source != "snapshot/s1" {
		t.Errorf("source %q", source)
	}
	if _, err := store.CreateVolume(t.Context(), "vol-1", Size{}, Source{Snapshot: "missing"}, Format{}); !errors.Is(err, ErrNotFound) {
		t.Errorf("a missing snapshot: %v", err)
	}
	if _, err := store.CreateVolume(t.Context(), "vol-1", Size{}, Source{Snapshot: "a", Volume: "b"}, Format{}); err == nil {
		t.Error("copied two sources")
	}
	if _, err := store.CreateVolume(t.Context(), "../vol", Size{}, Source{}, Format{}); err == nil {
		t.Error("accepted a path as a name")
	}
	if _, err := store.CreateSnapshot(t.Context(), "snapshot-1", "missing"); !errors.Is(err, ErrNotFound) {
		t.Errorf("a snapshot of a missing volume: %v", err)
	}
	if _, err := store.GrowVolume("missing", gib); !errors.Is(err, ErrNotFound) {
		t.Errorf("growing a missing volume: %v", err)
	}
	if err := store.DeleteSnapshot(t.Context(), "missing"); err != nil {
		t.Errorf("deleting a missing snapshot: %v", err)
	}
	if snapshots, err := store.Snapshots(""); err != nil || len(snapshots) != 0 {
		t.Errorf("snapshots %v, %v", snapshots, err)
	}
	if _, err := Open(Config{Root: t.TempDir(), ExtentSizeHint: -1}); err == nil {
		t.Error("accepted a negative hint")
	}
}
