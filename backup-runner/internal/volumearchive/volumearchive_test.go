// SPDX-License-Identifier: Apache-2.0

package volumearchive

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

var modified = time.Date(2026, 12, 8, 3, 4, 5, 0, time.UTC)

// volume makes a Volume's tree: nested directories, a file, an empty file, a sparse 4 MiB file with data at its end,
// a symlink, a second name of a file and a file only its owner reads.
func volume(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	must(t, os.MkdirAll(filepath.Join(root, "db", "pg_wal"), 0o750))
	must(t, os.WriteFile(filepath.Join(root, "db", "app.sqlite"), bytes.Repeat([]byte("row|"), 5000), 0o640))
	must(t, os.WriteFile(filepath.Join(root, "db", "empty"), nil, 0o600))
	sparse, err := os.Create(filepath.Join(root, "db", "pg_wal", "segment"))
	must(t, err)
	_, err = sparse.WriteAt([]byte("tail"), 4<<20-4)
	must(t, errors.Join(err, sparse.Close()))
	must(t, os.Symlink("db/app.sqlite", filepath.Join(root, "current")))
	must(t, os.Link(filepath.Join(root, "db", "app.sqlite"), filepath.Join(root, "db", "app.hardlink")))
	must(t, os.WriteFile(filepath.Join(root, "secret"), []byte("only mine"), 0o400))
	for _, name := range []string{"db/app.sqlite", "secret", "db/pg_wal", "db", "."} {
		must(t, os.Chtimes(filepath.Join(root, name), modified, modified))
	}
	return root
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func archived(t *testing.T, root string) ([]byte, Summary) {
	t.Helper()
	var archive bytes.Buffer
	summary, err := Write(t.Context(), root, &archive)
	must(t, err)
	return archive.Bytes(), summary
}

func TestAVolumeRoundTripsWithEveryFileChecked(t *testing.T) {
	source := volume(t)
	archive, written := archived(t, source)
	if written.Files != 4 || written.Directories != 3 || written.Links != 2 ||
		written.Bytes != 20000+4<<20+int64(len("only mine")) {
		t.Fatalf("written %+v", written)
	}
	target := t.TempDir()
	restored, err := Extract(t.Context(), bytes.NewReader(archive), target)
	if err != nil || restored != written {
		t.Fatalf("restored %+v, %v", restored, err)
	}
	for _, name := range []string{"db/app.sqlite", "db/empty", "db/pg_wal/segment", "secret"} {
		want, _ := os.ReadFile(filepath.Join(source, name))
		if got, err := os.ReadFile(filepath.Join(target, name)); err != nil || !bytes.Equal(got, want) {
			t.Errorf("%s differs: %v", name, err)
		}
	}
	if link, err := os.Readlink(filepath.Join(target, "current")); err != nil || link != "db/app.sqlite" {
		t.Errorf("symlink %q, %v", link, err)
	}
	first, _ := os.Stat(filepath.Join(target, "db", "app.sqlite"))
	second, _ := os.Stat(filepath.Join(target, "db", "app.hardlink"))
	if !os.SameFile(first, second) {
		t.Error("the hard link is a copy")
	}
	for name, mode := range map[string]os.FileMode{"secret": 0o400, "db": 0o750 | os.ModeDir,
		"db/app.sqlite": 0o640} {
		info, err := os.Stat(filepath.Join(target, name))
		if err != nil || info.Mode() != mode || !info.ModTime().Equal(modified) {
			t.Errorf("%s: %v %v, %v", name, info.Mode(), info.ModTime(), err)
		}
	}
	// macOS's APFS allocates what a seek skips; the Volumes' XFS keeps it a hole.
	if allocated := allocatedBytes(t, filepath.Join(target, "db", "pg_wal", "segment")); runtime.GOOS == "linux" &&
		allocated >= 1<<20 {
		t.Errorf("the sparse file takes %d bytes", allocated)
	}
}

// A Volume of many files has a manifest larger than the 1 MiB tar allows a PAX header: it still round-trips.
func TestAVolumeOfManyFilesRoundTrips(t *testing.T) {
	root := t.TempDir()
	// Long names make the manifest large with few files: about 1.2 MiB.
	directory := filepath.Join(root, strings.Repeat("uploads-of-a-long-directory-name-", 6))
	must(t, os.MkdirAll(directory, 0o755))
	for index := range 3500 {
		name := filepath.Join(directory, fmt.Sprintf("an-upload-with-a-long-enough-name-%05d.txt", index))
		must(t, os.WriteFile(name, []byte(name), 0o644))
	}
	archive, written := archived(t, root)
	if written.Files != 3500 {
		t.Fatalf("written %+v", written)
	}
	restored, err := Extract(t.Context(), bytes.NewReader(archive), t.TempDir())
	if err != nil || restored != written {
		t.Fatalf("restored %+v, %v", restored, err)
	}
}

func TestAnArchiveNotAsItsManifestSaysIsRefused(t *testing.T) {
	archive, _ := archived(t, volume(t))
	altered := bytes.Replace(archive, []byte("row|row|"), []byte("row|ROW|"), 1)
	withoutManifest := archive[:bytes.Index(archive, []byte(manifestRecord))-600]
	cases := map[string][]byte{"a changed byte": altered, "no manifest": withoutManifest,
		"an extra entry": withExtraEntry(t, archive)}
	for name, input := range cases {
		if _, err := Extract(t.Context(), bytes.NewReader(input), t.TempDir()); err == nil {
			t.Errorf("%s: extracted", name)
		}
	}
	if _, err := Extract(t.Context(), bytes.NewReader(altered), t.TempDir()); !errors.Is(err, ErrMismatch) {
		t.Errorf("a changed byte: %v", err)
	}
}

// withExtraEntry adds a file the manifest does not list before it.
func withExtraEntry(t *testing.T, archive []byte) []byte {
	t.Helper()
	reader := tar.NewReader(bytes.NewReader(archive))
	var out bytes.Buffer
	writer := tar.NewWriter(&out)
	for {
		header, err := reader.Next()
		if err != nil {
			t.Fatal(err)
		}
		if _, last := header.PAXRecords[manifestRecord]; last {
			must(t, writer.WriteHeader(&tar.Header{Name: "planted", Mode: 0o600, Size: 1, Typeflag: tar.TypeReg}))
			_, err := writer.Write([]byte("x"))
			must(t, err)
			must(t, writer.WriteHeader(header))
			_, err = io.Copy(writer, reader)
			must(t, errors.Join(err, writer.Close()))
			return out.Bytes()
		}
		must(t, writer.WriteHeader(header))
		_, err = io.Copy(writer, reader)
		must(t, err)
	}
}

func TestARestoreNeverWritesOutsideItsRoot(t *testing.T) {
	for _, name := range []string{"../escape", "/etc/passwd", "a/../../b"} {
		var archive bytes.Buffer
		writer := tar.NewWriter(&archive)
		must(t, writer.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: 1, Typeflag: tar.TypeReg}))
		_, err := writer.Write([]byte("x"))
		must(t, errors.Join(err, writer.Close()))
		if _, err := Extract(t.Context(), &archive, t.TempDir()); !errors.Is(err, ErrMismatch) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// A symlink in the archive cannot carry a later entry outside the root.
	outside := t.TempDir()
	var archive bytes.Buffer
	writer := tar.NewWriter(&archive)
	must(t, writer.WriteHeader(&tar.Header{Name: "out", Linkname: outside, Typeflag: tar.TypeSymlink}))
	must(t, writer.WriteHeader(&tar.Header{Name: "out/planted", Mode: 0o600, Size: 1, Typeflag: tar.TypeReg}))
	_, err := writer.Write([]byte("x"))
	must(t, errors.Join(err, writer.Close()))
	if _, err := Extract(t.Context(), &archive, t.TempDir()); err == nil {
		t.Fatal("wrote through a symlink")
	}
	if _, err := os.Stat(filepath.Join(outside, "planted")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("planted outside the root: %v", err)
	}
}

func TestASocketFailsTheBackupRatherThanBeingLeftOut(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "vol-")
	must(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	listener, err := net.Listen("unix", filepath.Join(root, "sock"))
	must(t, err)
	defer listener.Close()
	if _, err := Write(context.Background(), root, &bytes.Buffer{}); err == nil ||
		!errors.Is(err, ErrUnsupported) {
		t.Fatalf("archived a socket: %v", err)
	}
}

func TestFilesThatShareBlocksSayWhatTheyTakeBeyondTheirVolume(t *testing.T) {
	const mib = 1 << 20
	for name, test := range map[string]struct{ taken, capacity, free, want int64 }{
		"nothing shared on a full Volume":     {taken: 940 * mib, capacity: 1000 * mib, free: 10 * mib, want: 0},
		"shared, and fitting apart":           {taken: 900 * mib, capacity: 1000 * mib, free: 500 * mib, want: 0},
		"shared, and not fitting apart":       {taken: 1400 * mib, capacity: 1000 * mib, free: 200 * mib, want: 500 * mib},
		"shared, fitting but for the records": {taken: 990 * mib, capacity: 1000 * mib, free: 400 * mib, want: 90 * mib},
	} {
		if got := excess(test.taken, test.capacity, test.free); got != test.want {
			t.Errorf("%s: %d MiB beyond the Volume, want %d", name, got/mib, test.want/mib)
		}
	}
}
