//go:build integration && linux

package runtime

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// alpine stands in for an extension image: any image's root filesystem mounts the same way.
const alpine = "docker.io/library/alpine@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc"

// An image mount is the image's root filesystem, read-only, at its directory under the root; an image added to the
// running container's spec appears in it without a restart (the same process keeps running); removing the container
// unmounts its directory and removes its views from the snapshotter.
func TestImagesMountIntoARunningContainerWithoutARestart(t *testing.T) {
	ctx := context.Background()
	r := realReconciler(t, Store{Directory: t.TempDir()})
	r.Views = integrationRuntime
	r.ImageMountsDirectory = filepath.Join(t.TempDir(), "image-mounts")
	runReconciler(t, r)
	replica := shellReplica("it-images", "trap 'exit 0' TERM; while true; do sleep 1; done")
	root := "/opt/fastploy/extensions"
	replica.Spec.ImageMounts = &v1.ImageMounts{Root: root, Images: []v1.ImageMount{{Name: "alpine", Image: alpine}}}
	apply(t, r, "1", replica)
	within(t, 2*time.Minute, "it runs", func() bool { return phaseOf(r, "it-images") == v1.PhaseRunning })
	if code, out := execOutput(t, r, "it-images", "cat", root+"/alpine/etc/alpine-release"); code != 0 {
		t.Fatalf("the mounted image is not there: %d %s", code, out)
	}
	if code, _ := execOutput(t, r, "it-images", "touch", root+"/alpine/written"); code == 0 {
		t.Fatal("the mounted image is writable")
	}
	before := pidOf(t, "it-images")

	added := replica
	added.Spec.ImageMounts = &v1.ImageMounts{Root: root, Images: []v1.ImageMount{{Name: "alpine", Image: alpine},
		{Name: "busybox", Image: busybox}}}
	apply(t, r, "2", added)
	within(t, 2*time.Minute, "the added image appears in the running container", func() bool {
		code, _ := execOutput(t, r, "it-images", "test", "-x", root+"/busybox/bin/busybox")
		return code == 0
	})
	if after := pidOf(t, "it-images"); after != before {
		t.Fatalf("the container restarted: pid %d, then %d", before, after)
	}

	apply(t, r, "3")
	within(t, time.Minute, "the container and its image mounts are gone", func() bool {
		views, err := integrationRuntime.Views(ctx, imageViewPrefix+"it-images/")
		_, statErr := os.Stat(filepath.Join(r.ImageMountsDirectory, "it-images"))
		return err == nil && len(views) == 0 && errors.Is(statErr, os.ErrNotExist)
	})
}
