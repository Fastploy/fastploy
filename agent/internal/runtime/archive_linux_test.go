package runtime

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

type tarEntry struct {
	name, link, content string
	kind                byte
	mode                int64
	uid, gid            int
	modified            time.Time
}

func (e tarEntry) String() string { return fmt.Sprintf("%c %s %s", e.kind, e.name, e.link) }

var modified = time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)

// containerRoot makes a container's root beside a directory outside it that holds a secret:
//
//	root/data/{a.txt (0640), empty/, fifo, link-out -> ../../outside, link-passwd -> /etc/passwd, sub/b.txt}
//	root/escape -> ../outside, root/abs -> /etc
func containerRoot(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	root := filepath.Join(dir, "root")
	must(t, os.MkdirAll(filepath.Join(dir, "outside"), 0o755))
	must(t, os.WriteFile(filepath.Join(dir, "outside", "x"), []byte("secret"), 0o600))
	must(t, os.MkdirAll(filepath.Join(root, "data", "sub"), 0o755))
	must(t, os.MkdirAll(filepath.Join(root, "data", "empty"), 0o700))
	must(t, os.WriteFile(filepath.Join(root, "data", "a.txt"), []byte("alpha"), 0o640))
	must(t, os.Chmod(filepath.Join(root, "data", "a.txt"), 0o640))
	must(t, os.Chtimes(filepath.Join(root, "data", "a.txt"), modified, modified))
	must(t, os.WriteFile(filepath.Join(root, "data", "sub", "b.txt"), []byte("beta"), 0o644))
	must(t, unix.Mkfifo(filepath.Join(root, "data", "fifo"), 0o644))
	must(t, os.Symlink("../../outside", filepath.Join(root, "data", "link-out")))
	must(t, os.Symlink("/etc/passwd", filepath.Join(root, "data", "link-passwd")))
	must(t, os.Symlink("../outside", filepath.Join(root, "escape")))
	must(t, os.Symlink("/etc", filepath.Join(root, "abs")))
	return root
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func openRoot(t *testing.T, root string) int {
	t.Helper()
	fd, err := unix.Open(root, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	must(t, err)
	t.Cleanup(func() { _ = unix.Close(fd) })
	return fd
}

func archiveOf(t *testing.T, root int, path string) ([]tarEntry, error) {
	t.Helper()
	source, err := openArchiveIn(root, path)
	if err != nil {
		return nil, err
	}
	defer source.close()
	var out bytes.Buffer
	archive := tar.NewWriter(&out)
	must(t, source.write(archive))
	must(t, archive.Close())
	return untar(t, &out), nil
}

func untar(t *testing.T, r io.Reader) []tarEntry {
	t.Helper()
	var entries []tarEntry
	reader := tar.NewReader(r)
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			return entries
		}
		must(t, err)
		content, err := io.ReadAll(reader)
		must(t, err)
		entries = append(entries, tarEntry{name: header.Name, link: header.Linkname, content: string(content),
			kind: header.Typeflag, mode: header.Mode, uid: header.Uid, gid: header.Gid, modified: header.ModTime})
	}
}

func TestAnArchiveHoldsFilesDirectoriesAndSymlinksAsLinks(t *testing.T) {
	entries, err := archiveOf(t, openRoot(t, containerRoot(t)), "/data")
	must(t, err)
	want := fmt.Sprint([]tarEntry{{kind: tar.TypeDir, name: "data/"}, {kind: tar.TypeReg, name: "data/a.txt"},
		{kind: tar.TypeDir, name: "data/empty/"}, {kind: tar.TypeSymlink, name: "data/link-out", link: "../../outside"},
		{kind: tar.TypeSymlink, name: "data/link-passwd", link: "/etc/passwd"}, {kind: tar.TypeDir, name: "data/sub/"},
		{kind: tar.TypeReg, name: "data/sub/b.txt"}})
	if fmt.Sprint(entries) != want {
		t.Fatalf("entries %v\nwant    %v", entries, want)
	}
	file := entries[1]
	if file.content != "alpha" || file.mode != 0o640 || file.uid != os.Getuid() || file.gid != os.Getgid() ||
		!file.modified.Equal(modified) {
		t.Fatalf("a.txt %+v", file)
	}
	if entries[2].mode != 0o700 || entries[6].content != "beta" {
		t.Fatalf("empty %+v, b.txt %+v", entries[2], entries[6])
	}
}

func TestArchivePathsResolveInsideTheRoot(t *testing.T) {
	root := containerRoot(t)
	fd := openRoot(t, root)
	for _, path := range []string{"/escape/x", "/data/link-out/x", "/abs/passwd", "/data/a.txt/x", "/missing"} {
		if _, err := archiveOf(t, fd, path); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("%s: %v, want it missing inside the root", path, err)
		}
	}
	must(t, os.MkdirAll(filepath.Join(root, "outside"), 0o755))
	must(t, os.WriteFile(filepath.Join(root, "outside", "x"), []byte("inside"), 0o600))
	for _, path := range []string{"/escape/x", "/data/link-out/x"} {
		entries, err := archiveOf(t, fd, path)
		if err != nil || len(entries) != 1 || entries[0].name != "x" || entries[0].content != "inside" {
			t.Errorf("%s: %v %+v", path, err, entries)
		}
	}
	entries, err := archiveOf(t, fd, "/data/link-passwd")
	if err != nil || fmt.Sprint(entries) != "[2 link-passwd /etc/passwd]" {
		t.Errorf("a symlink asked for: %v %v", err, entries)
	}
	entries, err = archiveOf(t, fd, "/")
	if err != nil || len(entries) < 10 || entries[0].name != "./" || entries[1].name != "./abs" {
		t.Errorf("the root: %v %v", err, entries)
	}
}

func TestTheArchiveStreamAnswersATarGzOfTheContainersRoot(t *testing.T) {
	root := containerRoot(t)
	proc := t.TempDir()
	_, r, server := streamsFor(t, func(s *Streams) { s.Proc = proc })
	must(t, os.MkdirAll(filepath.Join(proc, strconv.Itoa(r.PID("r-a"))), 0o755))
	must(t, os.Symlink(root, filepath.Join(proc, strconv.Itoa(r.PID("r-a")), "root")))
	response, err := http.Get(server.URL + Prefix + "containers/r-a/archive?environment=prod&path=/data/sub")
	must(t, err)
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || response.Header.Get("Content-Type") != "application/gzip" ||
		response.Header.Get("Content-Disposition") != `attachment; filename=sub.tar.gz` {
		t.Fatalf("%d %v", response.StatusCode, response.Header)
	}
	unzipped, err := gzip.NewReader(response.Body)
	must(t, err)
	if entries := untar(t, unzipped); fmt.Sprint(entries) != "[5 sub/  0 sub/b.txt ]" || entries[1].content != "beta" {
		t.Fatalf("%v", entries)
	}
	if code, body := get(t, server.URL+Prefix+"containers/r-a/archive?environment=prod&path=/escape/x"); code != 404 {
		t.Fatalf("outside the root: %d %s", code, body)
	}
}

// A volume's archive is read from the snapshot taken for it, which is released once the archive was sent: the whole
// volume by default, or one path in it.
func TestAVolumeArchiveReadsItsSnapshot(t *testing.T) {
	archives := &fakeArchives{root: containerRoot(t)}
	_, _, server := streamsFor(t, func(streams *Streams) { streams.Volumes = archives })
	response, err := http.Get(server.URL + Prefix + "volumes/vol-a/archive?path=/data/sub")
	must(t, err)
	defer response.Body.Close()
	compressed, err := gzip.NewReader(response.Body)
	must(t, err)
	entries := untar(t, compressed)
	if response.StatusCode != http.StatusOK || len(entries) != 2 || entries[1].content != "beta" {
		t.Fatalf("%d %v", response.StatusCode, entries)
	}
	if taken := archives.snapshots(); !slices.Equal(taken, []string{"vol-a"}) || archives.released.Load() != 1 {
		t.Fatalf("taken %v, released %d", taken, archives.released.Load())
	}
}
