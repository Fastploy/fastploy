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
	select {
	case <-images.report:
	default:
		t.Fatal("no storage report was asked for")
	}
}
