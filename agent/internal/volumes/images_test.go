package volumes

import (
	"context"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

func testImages(server *fakeServer, post func(context.Context, []byte) error) *Images {
	now := time.Date(2026, 12, 7, 10, 0, 0, 0, time.UTC)
	return &Images{Volumes: server.volumes(), Post: post, Now: func() time.Time { return now },
		Config: image.Config{Root: server.paths.Mount}}
}

// Before install step 6 there is nothing to report and every volume operation fails with the reason; a filesystem
// boot could not mount is reported with its error, and no image is touched.
func TestVolumeOperationsWaitForTheVolumeFilesystem(t *testing.T) {
	server := newLoopServer()
	images := testImages(server, nil)
	if _, made := images.Collect(ctx); made {
		t.Fatal("reported before install step 6")
	}
	create := images.Executors()[v1.KindVolumeCreate]
	outcome := create(ctx, v1.Work{}, &v1.VolumeCreate{Volume: "vol-1", SizeBytes: 1 << 30})
	if outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, "install step 6") {
		t.Fatalf("outcome %+v", outcome)
	}
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	delete(server.mounts, server.paths.Mount)
	report, made := images.Collect(ctx)
	if !made || report.Error == nil || !strings.Contains(*report.Error, "not mounted") || report.Filesystem != nil ||
		len(report.Volumes) != 0 || report.Orphans == nil || report.Returned == nil {
		t.Fatalf("report %+v", report)
	}
	for kind, payload := range map[v1.Kind]any{
		v1.KindVolumeResize:     &v1.VolumeResize{Volume: "vol-1", SizeBytes: 1 << 30},
		v1.KindVolumeDelete:     &v1.VolumeDelete{Volume: "vol-1"},
		v1.KindVolumeQuarantine: &v1.VolumeQuarantine{Volume: "vol-1"},
		v1.KindVolumeReturn:     &v1.VolumeReturn{Volume: "vol-1"},
	} {
		if outcome := images.Executors()[kind](ctx, v1.Work{}, payload); outcome.State != v1.ResultFailed ||
			!strings.Contains(outcome.Error, "not mounted") {
			t.Errorf("%s: %+v", kind, outcome)
		}
	}
}

// The storage report's filesystem names the loop device with its direct I/O, or the named device without.
func TestTheStorageReportDescribesTheVolumeFilesystem(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	filesystem, err := server.volumes().Filesystem(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if filesystem.Kind != "loop" || filesystem.Device != "/dev/loop3" || filesystem.DirectIO == nil ||
		!*filesystem.DirectIO || filesystem.SizeBytes != 47*GiB || filesystem.UsedBytes != GiB || !filesystem.Reflink {
		t.Fatalf("filesystem %+v", filesystem)
	}
	server = newDeviceServer()
	if _, err := server.volumes().Install(ctx, Choice{Device: testDevice}); err != nil {
		t.Fatal(err)
	}
	filesystem, err = server.volumes().Filesystem(ctx)
	if err != nil || filesystem.Kind != "device" || filesystem.Device != testDevice || filesystem.DirectIO != nil {
		t.Fatalf("filesystem %+v, %v", filesystem, err)
	}
}

// A change asks for a report at once, besides the one every interval.
func TestTheStorageReportFollowsEachOperation(t *testing.T) {
	server := newLoopServer()
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	delete(server.mounts, server.paths.Mount)
	sent := make(chan []byte, 4)
	images := testImages(server, func(_ context.Context, body []byte) error {
		sent <- body
		return nil
	})
	reporting, stop := context.WithCancel(ctx)
	defer stop()
	go images.Report(reporting, time.Hour)
	first := <-sent
	images.Changed()
	second := <-sent
	var report v1.StorageReport
	if err := v1.Decode(second, &report); err != nil || report.Error == nil || string(first) != string(second) {
		t.Fatalf("report %s, %v", second, err)
	}
}
