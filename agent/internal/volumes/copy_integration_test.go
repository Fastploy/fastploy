//go:build integration && linux

package volumes

import (
	"bytes"
	"context"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// A volume copied between two volume filesystems on the real kernel, the receiver listening in
// a network namespace of its own, as another Server across wg0. The copy carries owners, modes, a hard link, a
// symlink and a sparse file, ends with one manifest on both sides, and leaves the source untouched; a sender whose
// volume is still mounted refuses to read it.
func TestAVolumeCopiesBetweenTwoNetworkNamespaces(t *testing.T) {
	ctx := context.Background()
	sending, receiving := copyImages(t), copyImages(t)
	path, peer, local := copyNamespace(t)
	run(t, sending, v1.KindVolumeCreate, &v1.VolumeCreate{Volume: "vol-source", SizeBytes: 1 << 30})
	source, err := sending.Stage(ctx, "vol-source", nil)
	must(t, err)
	writeTree(t, source)

	sender := &Copies{Mount: sending.CopyMount, Open: plainOpen, Address: func() (string, error) { return local, nil },
		Listen: net.Listen, Dial: (&net.Dialer{}).DialContext, Wait: 30 * time.Second}
	port := "9850"
	send := v1.VolumesCopy{Volume: "vol-source", Direction: v1.CopySend, Peer: "server-2",
		PeerAddress: net.JoinHostPort(peer, port), SealedToken: sealed("t1-token"), SizeBytes: 1 << 30}
	if outcome := finished(t, sender, sendWorkID, send); outcome.State != v1.ResultFailed ||
		!strings.Contains(outcome.Error, "in use") {
		t.Fatalf("a mounted volume was read: %+v", outcome)
	}
	must(t, sending.Unstage(ctx, "vol-source"))

	receiver := &Copies{Mount: receiving.CopyMount, Open: plainOpen,
		Address: func() (string, error) { return peer, nil }, Listen: listenInNamespace(path),
		Dial: (&net.Dialer{}).DialContext, Wait: 30 * time.Second}
	receive := v1.VolumesCopy{Volume: "vol-target", Direction: v1.CopyReceive, Peer: "server-1",
		PeerAddress: net.JoinHostPort(local, port), SealedToken: sealed("t1-token"), SizeBytes: 2 << 30}
	received := make(chan work.Outcome, 1)
	go func() { received <- finished(t, receiver, receiveWorkID, receive) }()
	sent := finished(t, sender, sendWorkID, send)
	got := <-received
	if sent.State != v1.ResultSucceeded || got.State != v1.ResultSucceeded {
		t.Fatalf("sent %+v, received %+v", sent, got)
	}
	if *sent.Data.(*v1.VolumesCopyResult) != *got.Data.(*v1.VolumesCopyResult) {
		t.Fatalf("manifests differ: %+v, %+v", sent.Data, got.Data)
	}

	target, err := receiving.Stage(ctx, "vol-target", nil)
	must(t, err)
	checkTree(t, target)
	source, err = sending.Stage(ctx, "vol-source", nil)
	must(t, err)
	checkTree(t, source)
	store, err := receiving.Store(ctx)
	must(t, err)
	if leftovers, _ := os.ReadDir(receiving.Copies); len(leftovers) != 0 {
		t.Fatalf("the copy left %v mounted", leftovers)
	}
	if usage, err := store.Usage(ctx); err != nil || len(usage.Volumes) != 1 || usage.Volumes[0].SizeBytes < 2<<30 {
		t.Fatalf("the received volume %+v, %v", usage, err)
	}
	must(t, receiving.Unstage(ctx, "vol-target"))
	must(t, sending.Unstage(ctx, "vol-source"))
}

func run(t *testing.T, images *Images, kind v1.Kind, payload any) {
	t.Helper()
	if outcome := images.Executors()[kind](context.Background(), v1.Work{}, payload); outcome.State !=
		v1.ResultSucceeded {
		t.Fatalf("%s: %+v", kind, outcome)
	}
}

func copyImages(t *testing.T) *Images {
	t.Helper()
	volumes := sizedRoot(t, "80G")
	if _, err := volumes.Make(context.Background(), Choice{}); err != nil {
		t.Fatal(err)
	}
	return &Images{Volumes: volumes, Now: time.Now, Copies: t.TempDir(),
		Config: image.Config{Root: volumes.Paths.Mount, Staging: t.TempDir()}}
}

func plainOpen(sealed []byte) ([]byte, error) { return sealed, nil }

// finished runs a copy's item and waits for its end.
func finished(t *testing.T, copies *Copies, id string, request v1.VolumesCopy) work.Outcome {
	t.Helper()
	outcomes := make(chan work.Outcome, 1)
	copies.Finish = func(_ string, outcome work.Outcome) error {
		outcomes <- outcome
		return nil
	}
	if outcome := copies.Execute(context.Background(), v1.Work{ID: id}, &request); outcome.State !=
		v1.ResultRunning {
		return outcome
	}
	select {
	case outcome := <-outcomes:
		return outcome
	case <-time.After(2 * time.Minute):
		t.Fatal("the copy never ended")
		return work.Outcome{}
	}
}

// writeTree is a volume's files as an App leaves them: owned by its user, a database, a hard link, a symlink and a
// sparse file.
func writeTree(t *testing.T, root string) {
	t.Helper()
	must(t, os.MkdirAll(filepath.Join(root, "db"), 0o750))
	must(t, os.WriteFile(filepath.Join(root, "db", "app.sqlite"), bytes.Repeat([]byte("row|"), 1<<18), 0o640))
	must(t, os.Link(filepath.Join(root, "db", "app.sqlite"), filepath.Join(root, "db", "app.link")))
	must(t, os.Symlink("db/app.sqlite", filepath.Join(root, "current")))
	sparse, err := os.Create(filepath.Join(root, "sparse"))
	must(t, err)
	_, err = sparse.WriteAt([]byte("end"), 64<<20)
	must(t, err)
	must(t, sparse.Close())
	for _, name := range []string{".", "db", "db/app.sqlite", "sparse"} {
		must(t, os.Lchown(filepath.Join(root, name), 1000, 1000))
	}
}

func checkTree(t *testing.T, root string) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(root, "db", "app.sqlite"))
	if err != nil || !bytes.Equal(data, bytes.Repeat([]byte("row|"), 1<<18)) {
		t.Fatalf("app.sqlite: %d bytes, %v", len(data), err)
	}
	first, _ := os.Stat(filepath.Join(root, "db", "app.sqlite"))
	second, _ := os.Stat(filepath.Join(root, "db", "app.link"))
	if !os.SameFile(first, second) {
		t.Error("the hard link is a copy")
	}
	if link, err := os.Readlink(filepath.Join(root, "current")); err != nil || link != "db/app.sqlite" {
		t.Errorf("symlink %q, %v", link, err)
	}
	for _, name := range []string{".", "db", "db/app.sqlite"} {
		uid, err := image.OwnerUID(filepath.Join(root, name))
		if err != nil || uid != 1000 {
			t.Errorf("%s belongs to %d, %v", name, uid, err)
		}
	}
	var stat unix.Stat_t
	must(t, unix.Stat(filepath.Join(root, "sparse"), &stat))
	if stat.Size != 64<<20+3 || stat.Blocks*512 >= 1<<20 {
		t.Errorf("the sparse file is %d bytes and takes %d", stat.Size, stat.Blocks*512)
	}
}

// copyNamespace is a network namespace joined to this one by a veth pair, as another Server is across wg0: this side
// is local, the namespace's side peer.
func copyNamespace(t *testing.T) (path, peer, local string) {
	t.Helper()
	name := "fpcopy" + strconv.Itoa(os.Getpid()%10000)
	ip := func(args ...string) {
		t.Helper()
		if output, err := exec.Command("ip", args...).CombinedOutput(); err != nil {
			t.Fatalf("ip %v: %v: %s", args, err, output)
		}
	}
	ip("netns", "add", name)
	t.Cleanup(func() { _ = exec.Command("ip", "netns", "delete", name).Run() })
	ip("link", "add", name+"h", "type", "veth", "peer", "name", name+"p")
	t.Cleanup(func() { _ = exec.Command("ip", "link", "delete", name+"h").Run() })
	ip("link", "set", name+"p", "netns", name)
	ip("address", "add", "10.199.9.1/30", "dev", name+"h")
	ip("link", "set", name+"h", "up")
	ip("-n", name, "address", "add", "10.199.9.2/30", "dev", name+"p")
	ip("-n", name, "link", "set", name+"p", "up")
	ip("-n", name, "link", "set", "lo", "up")
	return "/var/run/netns/" + name, "10.199.9.2", "10.199.9.1"
}

// listenInNamespace opens a listener on a thread switched into the namespace at path: the socket stays there.
func listenInNamespace(path string) func(network, address string) (net.Listener, error) {
	return func(network, address string) (net.Listener, error) {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		origin, err := os.Open("/proc/thread-self/ns/net")
		if err != nil {
			return nil, err
		}
		defer origin.Close()
		target, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		defer target.Close()
		if err := unix.Setns(int(target.Fd()), unix.CLONE_NEWNET); err != nil {
			return nil, err
		}
		defer func() {
			if err := unix.Setns(int(origin.Fd()), unix.CLONE_NEWNET); err != nil {
				panic(err)
			}
		}()
		return net.Listen(network, address)
	}
}
