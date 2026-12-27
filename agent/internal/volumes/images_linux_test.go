package volumes

import (
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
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

// So does the end of a copy, failed or not: its new volume was made, and may be reported mounted, before.
func TestTheEndOfACopyAsksForAStorageReport(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	images := testImages(server, nil)
	images.Config = image.Config{Root: t.TempDir(), Staging: t.TempDir()}
	_, _, release, err := images.Receive(ctx, v1.VolumesCopy{Copy: "copy-1", Stage: v1.CopyLive, Volume: "vol-1",
		SizeBytes: 1 << 30})
	if err != nil {
		t.Fatal(err)
	}
	images.Changed()
	<-images.report
	if err := release(); err != nil {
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
