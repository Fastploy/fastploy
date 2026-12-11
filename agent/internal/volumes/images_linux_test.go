package volumes

import (
	"testing"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

// Unstaging a volume asks for a storage report, so the control plane learns at once that its image is free to delete.
func TestUnstagingAVolumeAsksForAStorageReport(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	images := testImages(server, nil)
	images.Config = image.Config{Root: t.TempDir(), Staging: t.TempDir()}
	if err := images.Unstage(ctx, "vol-1"); err != nil {
		t.Fatal(err)
	}
	assertReportAskedFor(t, images)
}

// So does the end of a copy, failed or not: its new volume was made, and reported mounted, when the copy started.
func TestReleasingACopysVolumeAsksForAStorageReport(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	images := testImages(server, nil)
	images.Config = image.Config{Root: t.TempDir(), Staging: t.TempDir()}
	store, err := images.Store(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := images.releaseCopy(ctx, store, t.TempDir(), "vol-1"); err != nil {
		t.Fatal(err)
	}
	assertReportAskedFor(t, images)
}

func assertReportAskedFor(t *testing.T, images *Images) {
	t.Helper()
	select {
	case <-images.report:
	default:
		t.Fatal("no storage report was asked for")
	}
}
