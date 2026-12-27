//go:build integration && linux

package volumes

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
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

const copyID = "0a1b2c3d-0050-4000-8000-000000000050"

// copyPair is a sending and a receiving Server on the real kernel, the receiver listening in a network namespace of
// its own, as another Server across wg0.
type copyPair struct {
	sending, receiving *Images
	sender, receiver   *Copies
	send, receive      v1.VolumesCopy
}

func newCopyPair(t *testing.T) *copyPair {
	t.Helper()
	pair := &copyPair{sending: copyImages(t), receiving: copyImages(t)}
	path, peer, local := copyNamespace(t)
	pair.sender = &Copies{Images: pair.sending, Open: plainOpen,
		Address: func() (string, error) { return local, nil }, Listen: net.Listen,
		Dial: (&net.Dialer{}).DialContext, Wait: 30 * time.Second}
	pair.receiver = &Copies{Images: pair.receiving, Open: plainOpen,
		Address: func() (string, error) { return peer, nil }, Listen: listenInNamespace(path),
		Dial: (&net.Dialer{}).DialContext, Wait: 30 * time.Second}
	pair.send = v1.VolumesCopy{Copy: copyID, Volume: "vol-source", Direction: v1.CopySend, Peer: "server-2",
		PeerAddress: net.JoinHostPort(peer, "9850"), SealedToken: sealed("t1-token"), SizeBytes: 1 << 30}
	pair.receive = v1.VolumesCopy{Copy: copyID, Volume: "vol-target", Direction: v1.CopyReceive, Peer: "server-1",
		PeerAddress: net.JoinHostPort(local, "9850"), SealedToken: sealed("t1-token"), SizeBytes: 2 << 30,
		AppVolume: "app-volume"}
	return pair
}

// run runs one stage on both sides.
func (p *copyPair) run(t *testing.T, stage string) (sent, received work.Outcome) {
	t.Helper()
	p.send.Stage, p.receive.Stage = stage, stage
	outcomes := make(chan work.Outcome, 1)
	go func() { outcomes <- finished(t, p.receiver, receiveWorkID, p.receive) }()
	sent = finished(t, p.sender, sendWorkID, p.send)
	return sent, <-outcomes
}

func (p *copyPair) succeed(t *testing.T, stage string) v1.VolumesCopyResult {
	t.Helper()
	sent, received := p.run(t, stage)
	if sent.State != v1.ResultSucceeded || received.State != v1.ResultSucceeded {
		t.Fatalf("%s: sent %+v, received %+v", stage, sent, received)
	}
	result := *sent.Data.(*v1.VolumesCopyResult)
	if result != *received.Data.(*v1.VolumesCopyResult) {
		t.Fatalf("%s: the sides differ: %+v, %+v", stage, sent.Data, received.Data)
	}
	return result
}

func snapshotNames(t *testing.T, images *Images) []string {
	t.Helper()
	store, err := images.Store(context.Background())
	must(t, err)
	snapshots, err := store.Snapshots("")
	must(t, err)
	names := []string{}
	for _, snapshot := range snapshots {
		names = append(names, snapshot.Name)
	}
	return names
}

// A volume moves while a container keeps writing to it, making, changing, truncating and deleting files: the live copy
// needs no stop, the received volume cannot be mounted before the final one, and that one brings every file as the
// source left it, with owners, modes, links and holes.
func TestAVolumeMovesWhileItIsWritten(t *testing.T) {
	ctx := context.Background()
	pair := newCopyPair(t)
	run(t, pair.sending, v1.KindVolumeCreate, &v1.VolumeCreate{Volume: "vol-source", SizeBytes: 1 << 30})
	source, err := pair.sending.Stage(ctx, "vol-source", nil)
	must(t, err)
	writeTree(t, source)

	stop, stopped := make(chan struct{}), make(chan error, 1)
	go func() { stopped <- churn(filepath.Join(source, "db"), stop) }()
	// Written but not synced, so still in memory: the live copy must carry it, not the final one.
	must(t, os.WriteFile(filepath.Join(source, "unsynced"), noise(100<<20), 0o600))
	live := pair.succeed(t, v1.CopyLive)
	if live.Rounds < 3 || live.Bytes < 100<<20 {
		t.Fatalf("the live copy carried %+v", live)
	}
	if report, _ := pair.receiving.Collect(ctx); len(report.Volumes) != 1 || report.Volumes[0].Moved != nil {
		t.Fatalf("a half-copied volume is reported as moved: %+v", report.Volumes)
	}
	if names := snapshotNames(t, pair.sending); len(names) != 1 {
		t.Fatalf("the live copy left the snapshots %v", names)
	}
	if _, err := pair.receiving.Stage(ctx, "vol-target", nil); err == nil || !strings.Contains(err.Error(),
		"still being copied") {
		t.Fatalf("a half-copied volume was mounted: %v", err)
	}
	<-time.After(300 * time.Millisecond)
	close(stop)
	must(t, <-stopped)
	before := treeDigest(t, source)
	// The final copy waits for the volume's last container.
	go func() {
		<-time.After(500 * time.Millisecond)
		if err := pair.sending.Unstage(ctx, "vol-source"); err != nil {
			t.Error(err)
		}
	}()
	final := pair.succeed(t, v1.CopyFinal)
	t.Logf("live %+v, final %+v", live, final)
	if final.Rounds != 1 || final.Bytes == 0 || final.Bytes > 80<<20 {
		t.Fatalf("the final copy carried %+v", final)
	}

	report, _ := pair.receiving.Collect(ctx)
	if len(report.Volumes) != 1 || report.Volumes[0].Moved == nil || report.Volumes[0].Moved.AppVolume != "app-volume" {
		t.Fatalf("the report does not name the Volume that moved here: %+v", report.Volumes)
	}

	target, err := pair.receiving.Stage(ctx, "vol-target", nil)
	must(t, err)
	checkTree(t, target)
	if after := treeDigest(t, target); after != before {
		t.Fatal("the moved volume differs from the source")
	}
	// The copy's own size: the filesystem grew to it.
	var stat unix.Statfs_t
	must(t, unix.Statfs(target, &stat))
	if size := int64(stat.Blocks) * stat.Bsize; size < 19<<30/10 {
		t.Fatalf("the moved volume's filesystem has %d bytes", size)
	}
	must(t, pair.receiving.Unstage(ctx, "vol-target"))
	source, err = pair.sending.Stage(ctx, "vol-source", nil)
	must(t, err)
	if treeDigest(t, source) != before {
		t.Fatal("the copy changed its source")
	}
	must(t, pair.sending.Unstage(ctx, "vol-source"))
	if left := append(snapshotNames(t, pair.sending), snapshotNames(t, pair.receiving)...); len(left) != 0 {
		t.Fatalf("the copy left the snapshots %v", left)
	}
	if left, _ := os.ReadDir(pair.receiving.Copies); len(left) != 0 {
		t.Fatalf("the copy left %v mounted", left)
	}
}

// A move cancelled in its live copy, by deleting what it writes, ends both sides and leaves the source as it was; a
// live copy then starts again from nothing, and a whole one needs no live one.
func TestAMoveCancelledWhileItCopiesLeavesNothing(t *testing.T) {
	ctx := context.Background()
	pair := newCopyPair(t)
	run(t, pair.sending, v1.KindVolumeCreate, &v1.VolumeCreate{Volume: "vol-source", SizeBytes: 1 << 30})
	source, err := pair.sending.Stage(ctx, "vol-source", nil)
	must(t, err)
	writeTree(t, source)
	must(t, os.WriteFile(filepath.Join(source, "big"), noise(600<<20), 0o600))
	deleted := make(chan error, 1)
	go func() {
		store, err := pair.receiving.Store(ctx)
		for usage := (image.Usage{}); err == nil && t.Context().Err() == nil; usage, err = store.Usage(ctx) {
			if len(usage.Volumes) == 1 && usage.Volumes[0].AllocatedBytes > 64<<20 {
				err = store.DeleteVolume(ctx, "vol-target")
				break
			}
		}
		deleted <- err
	}()
	sent, received := pair.run(t, v1.CopyLive)
	must(t, <-deleted)
	if sent.State != v1.ResultFailed || received.State != v1.ResultFailed || !strings.Contains(sent.Error, "deleted") {
		t.Fatalf("sent %+v, received %+v", sent, received)
	}
	if names := snapshotNames(t, pair.sending); len(names) != 0 {
		t.Fatalf("the cancelled copy left the snapshots %v", names)
	}
	pair.succeed(t, v1.CopyLive)
	pair.sending.Now = func() time.Time { return time.Now().Add(copyExpiry + time.Minute) }
	if _, made := pair.sending.Collect(ctx); !made || len(snapshotNames(t, pair.sending)) != 0 {
		t.Fatalf("a move that never ended keeps the snapshots %v", snapshotNames(t, pair.sending))
	}
	pair.succeed(t, v1.CopyLive)
	run(t, pair.sending, v1.KindVolumeSnapshotDelete, &v1.VolumeSnapshotDelete{Snapshot: copyID})
	if names := snapshotNames(t, pair.sending); len(names) != 0 {
		t.Fatalf("the ended move left the snapshots %v", names)
	}
	before := treeDigest(t, source)
	must(t, pair.sending.Unstage(ctx, "vol-source"))
	if sent, _ := pair.run(t, v1.CopyFinal); sent.State != v1.ResultFailed ||
		!strings.Contains(sent.Error, "does not exist") {
		t.Fatalf("a final copy without its live one: %+v", sent)
	}
	pair.succeed(t, v1.CopyWhole)
	target, err := pair.receiving.Stage(ctx, "vol-target", nil)
	must(t, err)
	if treeDigest(t, target) != before {
		t.Fatal("the whole copy differs from the source")
	}
	must(t, pair.receiving.Unstage(ctx, "vol-target"))
}

func noise(size int) []byte {
	content := make([]byte, size)
	source := rand.NewChaCha8([32]byte{1})
	_, _ = source.Read(content)
	return content
}

// churn writes below directory as a database and its neighbours do, until stop closes: pages in place with an fsync, a
// log that grows and starts over, files made and deleted, and holes.
func churn(directory string, stop chan struct{}) error {
	random := rand.New(rand.NewPCG(5, 6))
	pages, err := os.Create(filepath.Join(directory, "pages"))
	if err != nil {
		return err
	}
	defer pages.Close()
	log, err := os.Create(filepath.Join(directory, "log"))
	if err != nil {
		return err
	}
	defer log.Close()
	page := make([]byte, 8192)
	for turn := 0; ; turn++ {
		select {
		case <-stop:
			return nil
		default:
		}
		for index := range page {
			page[index] = byte(random.Uint32())
		}
		if _, err := pages.WriteAt(page, random.Int64N(8192)*8192); err != nil {
			return err
		}
		if _, err := log.Write(page[:1000]); err != nil {
			return err
		}
		name := filepath.Join(directory, "part-"+strconv.Itoa(turn%50))
		switch {
		case turn%7 == 0:
			err = os.WriteFile(name, page[:random.IntN(len(page))], 0o600)
		case turn%11 == 0:
			err = os.RemoveAll(name)
		case turn%13 == 0:
			err = unix.Fallocate(int(pages.Fd()), unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE,
				random.Int64N(8192)*8192, 65536)
		case turn%17 == 0:
			err = pages.Sync()
		case turn%997 == 0:
			err = errors.Join(log.Truncate(0), func() error { _, err := log.Seek(0, 0); return err }())
		}
		if err != nil {
			return err
		}
	}
}

// treeDigest is the SHA-256 of every file below root with its name, size and content.
func treeDigest(t *testing.T, root string) string {
	t.Helper()
	sum := sha256.New()
	must(t, filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		fmt.Fprintln(sum, strings.TrimPrefix(path, root), info.Mode(), info.ModTime().UnixNano())
		if !info.Mode().IsRegular() {
			return nil
		}
		file, err := os.Open(path)
		if err != nil {
			return err
		}
		defer file.Close()
		size, err := io.Copy(sum, file)
		fmt.Fprintln(sum, size)
		return err
	}))
	return hex.EncodeToString(sum.Sum(nil))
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
