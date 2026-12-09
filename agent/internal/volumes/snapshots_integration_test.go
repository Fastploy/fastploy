//go:build integration && linux

package volumes

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

// The snapshot kinds on a real volume filesystem: volume.snapshot of a mounted volume reports its freeze, volume.clone
// makes a volume with the snapshot's files, volume.snapshotDelete removes it, and an archive's snapshot is staged
// read-only and gone once released, as is one a killed Agent left.
func TestTheSnapshotKindsOnARealKernel(t *testing.T) {
	volumes := sizedRoot(t, "80G")
	ctx := context.Background()
	if _, err := volumes.Make(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	staging := t.TempDir()
	images := &Images{Volumes: volumes, Now: time.Now, Config: image.Config{Root: volumes.Paths.Mount,
		ThawTimer: true, Staging: staging}}
	run := func(kind v1.Kind, payload any) {
		outcome := images.Executors()[kind](ctx, v1.Work{}, payload)
		if outcome.State != v1.ResultSucceeded {
			t.Fatalf("%s: %+v", kind, outcome)
		}
	}
	run(v1.KindVolumeCreate, &v1.VolumeCreate{Volume: "vol-app", SizeBytes: 1 << 30})
	live, err := images.Stage(ctx, "vol-app", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(live, "app.db"), []byte("rows"), 0o600); err != nil {
		t.Fatal(err)
	}
	outcome := images.Executors()[v1.KindVolumeSnapshot](ctx, v1.Work{},
		&v1.VolumeSnapshot{Volume: "vol-app", Snapshot: "snap-app"})
	result, ok := outcome.Data.(*v1.VolumeSnapshotResult)
	if outcome.State != v1.ResultSucceeded || !ok || result.SizeBytes != 1<<30 || result.BlockedMicroseconds <= 0 {
		t.Fatalf("snapshot %+v %+v", outcome, result)
	}
	run(v1.KindVolumeClone, &v1.VolumeClone{Volume: "vol-restored", Snapshot: "snap-app", SizeBytes: 2 << 30})
	restored, err := images.Stage(ctx, "vol-restored", nil)
	if err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(filepath.Join(restored, "app.db")); err != nil || string(data) != "rows" {
		t.Fatalf("the clone holds %q, %v", data, err)
	}

	root, release, err := images.SnapshotForArchive(ctx, "vol-app")
	if err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(filepath.Join(root, "app.db")); err != nil || string(data) != "rows" {
		t.Fatalf("the archive's snapshot holds %q, %v", data, err)
	}
	release()
	store, err := images.Store(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if snapshots, _ := store.Snapshots("vol-app"); len(snapshots) != 1 {
		t.Fatalf("snapshots after the archive %+v", snapshots)
	}
	// An archive's snapshot a killed Agent left is removed when the next Agent opens the store.
	if _, err := store.CreateSnapshot(ctx, "vol-app"+archiveSnapshot+"left", "vol-app"); err != nil {
		t.Fatal(err)
	}
	reopened := &Images{Volumes: volumes, Now: time.Now, Config: images.Config}
	again, err := reopened.Store(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if snapshots, _ := again.Snapshots("vol-app"); len(snapshots) != 1 || strings.Contains(snapshots[0].Name,
		archiveSnapshot) {
		t.Fatalf("snapshots after a restart %+v", snapshots)
	}

	run(v1.KindVolumeSnapshotDelete, &v1.VolumeSnapshotDelete{Snapshot: "snap-app"})
	run(v1.KindVolumeSnapshotDelete, &v1.VolumeSnapshotDelete{Snapshot: "snap-app"})
	for _, volume := range []string{"vol-app", "vol-restored"} {
		if err := images.Unstage(ctx, volume); err != nil {
			t.Fatal(err)
		}
		run(v1.KindVolumeDelete, &v1.VolumeDelete{Volume: volume})
	}
}
