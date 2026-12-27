//go:build integration && linux

package volumes

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

// A small volume written at full speed grows ahead of the writer up to its largest size, and what was deleted in it
// goes back to the Server.
func TestAVolumeGrowsBeforeItIsFull(t *testing.T) {
	volumes, store, keeper := kept(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if _, err := store.CreateVolume(ctx, "small", image.Size{Required: GiB}, image.Source{}, image.Format{}); err != nil {
		t.Fatal(err)
	}
	path, err := store.Stage(ctx, "small", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Unstage(context.Background(), "small") })
	images := &Images{Volumes: volumes, store: store, Now: time.Now, report: make(chan struct{}, 1)}
	growth := &Growth{Images: images, Now: time.Now,
		Limits: func() []v1.VolumeLimit { return []v1.VolumeLimit{{Volume: "small", MaxBytes: 5 * GiB}} }}
	go keeper.Run(ctx)
	go growth.Run(ctx)

	file, err := os.Create(filepath.Join(path, "data"))
	if err != nil {
		t.Fatal(err)
	}
	busy := &writer{file: file, seed: 7}
	if err := busy.fill(3 * 1024); err != nil {
		t.Fatalf("a volume of 1 GiB that may grow to 5 refused 3 GiB: %v", err)
	}
	busy.check(t)
	fill, mounted, err := store.Fill("small")
	if err != nil || !mounted || fill.SizeBytes < 4*GiB || fill.SizeBytes > 5*GiB {
		t.Fatalf("fill %+v, %t, %v", fill, mounted, err)
	}

	before := allocatedIn(t, store)
	if err := file.Truncate(0); err != nil {
		t.Fatal(err)
	}
	sh(t, "sync -f "+path)
	if err := store.Trim(ctx); err != nil {
		t.Fatal(err)
	}
	after := allocatedIn(t, store)
	t.Logf("a volume that held %s takes %s once its file was emptied", Gibs(before), Gibs(after))
	if after > GiB/2 {
		t.Fatal("what was deleted stays taken")
	}
	_ = file.Close()
}

func allocatedIn(t *testing.T, store *image.Store) int64 {
	t.Helper()
	usage, err := store.Usage(context.Background())
	if err != nil || len(usage.Volumes) != 1 {
		t.Fatalf("usage %+v, %v", usage, err)
	}
	return usage.Volumes[0].AllocatedBytes
}

// On a Server without room for the whole step, a volume takes what is left instead of filling up beside it.
func TestAVolumeGrowsIntoTheLastRoom(t *testing.T) {
	_, store, _ := kept(t)
	ctx := context.Background()
	if _, err := store.CreateVolume(ctx, "small", image.Size{Required: GiB}, image.Source{}, image.Format{}); err != nil {
		t.Fatal(err)
	}
	largest, err := store.LargestSize("small")
	if err != nil {
		t.Fatal(err)
	}
	others := image.Size{Required: largest - GiB - GiB/2}
	if _, err := store.CreateVolume(ctx, "others", others, image.Source{}, image.Format{}); err != nil {
		t.Fatal(err)
	}
	grown, err := grow(ctx, store, "small", GiB, 3*GiB)
	if err != nil || grown.SizeBytes != GiB+GiB/2 {
		t.Fatalf("grown to %s, %v", Gibs(grown.SizeBytes), err)
	}
	if _, err := grow(ctx, store, "small", grown.SizeBytes, 3*GiB); !errors.Is(err, image.ErrNoRoom) {
		t.Fatalf("a full Server: %v", err)
	}
}
