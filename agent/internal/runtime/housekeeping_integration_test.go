//go:build integration

package runtime

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/containerd/errdefs"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// Image collection on real containerd: with the root forced under its threshold, an image only a stopped container
// uses stays, and an image nothing uses is removed with its content.
func TestHousekeepingRemovesTheImageNothingUses(t *testing.T) {
	ctx := context.Background()
	for _, image := range []string{busybox, redis} {
		if err := integrationRuntime.Pull(ctx, image, nil); err != nil {
			t.Fatal(err)
		}
	}
	client, err := integrationRuntime.connected()
	if err != nil {
		t.Fatal(err)
	}
	unused, err := client.GetImage(ctx, redis)
	if err != nil {
		t.Fatal(err)
	}
	replica := shellReplica("it-prune", "true")
	if err := integrationRuntime.Create(ctx, Create{ID: replica.ID, Spec: replica.Spec, Priority: replica.Priority,
		Labels: map[string]string{LabelReplica: replica.ID}}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = integrationRuntime.Remove(ctx, replica.ID) })
	housekeeping := Housekeeping{Store: integrationRuntime, Logs: Logs{Directory: t.TempDir()},
		Desired: func() ([]v1.Replica, bool) { return nil, true },
		Root:    func() (int64, int64, error) { return 0, 1 << 40, nil },
		Now:     time.Now}
	housekeeping.Pass(ctx)
	images, err := integrationRuntime.Images(ctx)
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(images))
	for _, image := range images {
		names = append(names, image.Name)
	}
	if !slices.Contains(names, busybox) || slices.Contains(names, redis) {
		t.Fatalf("images after collection: %v", names)
	}
	// Its content went with it: the removal waited for containerd's collection.
	if _, err := client.ContentStore().Info(ctx, unused.Target().Digest); !errdefs.IsNotFound(err) {
		t.Fatalf("the unused image's index is still there: %v", err)
	}
}

func TestRuntimeFactsNameContainerdsVersion(t *testing.T) {
	facts := integrationRuntime.Facts(context.Background())
	if facts == nil || !facts.Healthy || facts.ContainerdVersion == "" {
		t.Fatalf("facts %+v", facts)
	}
}
