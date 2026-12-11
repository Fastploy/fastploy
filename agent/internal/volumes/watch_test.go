package volumes

import (
	"context"
	"testing"
)

// The volume filesystem opens on the mount itself, each time it is mounted: what waits for it goes on at once and a
// storage report follows. Other mounts change nothing.
func TestWhatWaitsForTheVolumeFilesystemGoesOnOnceItIsMounted(t *testing.T) {
	server := newLoopServer()
	server.mountChanges = make(chan struct{})
	if _, err := server.volumes().Install(ctx, Choice{}); err != nil {
		t.Fatal(err)
	}
	number := server.mounts[server.paths.Mount]
	delete(server.mounts, server.paths.Mount)
	images := testImages(server, nil)
	images.Config.Root, images.Config.Staging = t.TempDir(), t.TempDir()
	watching, stop := context.WithCancel(ctx)
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		images.Watch(watching)
	}()
	change := func(mounts map[string]string) {
		server.mutex.Lock()
		server.mounts = mounts
		server.mutex.Unlock()
		server.mountChanges <- struct{}{}
		// Taken only once the watcher looked at the change before.
		server.mountChanges <- struct{}{}
	}
	refuse := func(opened <-chan struct{}, why string) {
		select {
		case <-opened:
			t.Fatal(why)
		default:
		}
	}
	for range 2 {
		opened := images.Opened()
		change(map[string]string{"/mnt/other": "8:17"})
		refuse(opened, "another filesystem's mount opened the volumes")
		change(map[string]string{server.paths.Mount: number})
		<-opened
		opened = images.Opened()
		change(map[string]string{server.paths.Mount: number, "/mnt/other": "8:17"})
		refuse(opened, "a mounted volume filesystem opened again")
	}
	stop()
	<-ended
	select {
	case <-images.report:
	default:
		t.Fatal("no storage report was asked for")
	}
}
