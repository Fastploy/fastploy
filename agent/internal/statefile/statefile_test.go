package statefile

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// recordSyncs has Write's flushes recorded instead of done; fail is what they answer.
func recordSyncs(t *testing.T, fail error) *[]string {
	t.Helper()
	synced, real := []string{}, syncFile
	t.Cleanup(func() { syncFile = real })
	syncFile = func(file *os.File) error {
		info, err := file.Stat()
		if err != nil {
			return err
		}
		if info.IsDir() {
			synced = append(synced, "directory")
		} else {
			synced = append(synced, "file")
		}
		return fail
	}
	return &synced
}

func only(t *testing.T, directory string, names ...string) {
	t.Helper()
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	var found []string
	for _, entry := range entries {
		found = append(found, entry.Name())
	}
	if !slices.Equal(found, names) {
		t.Errorf("the directory holds %v, want %v", found, names)
	}
}

// The data is on the disk before its name is, and the name before Write returns: a power cut leaves the old file or
// the new one.
func TestWriteFlushesTheFileThenItsDirectory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	synced := recordSyncs(t, nil)
	for _, data := range []string{"first", "second"} {
		if err := Write(path, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
		if written, err := os.ReadFile(path); err != nil || string(written) != data {
			t.Fatalf("read %q, %v", written, err)
		}
	}
	if !slices.Equal(*synced, []string{"file", "directory", "file", "directory"}) {
		t.Errorf("flushed %v", *synced)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("mode %v, %v", info.Mode(), err)
	}
	only(t, filepath.Dir(path), "state.json")
}

// What the disk did not take is not written: the file stays as it was, and nothing is left beside it.
func TestAFailedFlushLeavesTheFileAsItWas(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	if err := Write(path, []byte("first"), 0o600); err != nil {
		t.Fatal(err)
	}
	full := errors.New("input/output error")
	recordSyncs(t, full)
	if err := Write(path, []byte("second"), 0o600); !errors.Is(err, full) {
		t.Fatalf("error %v", err)
	}
	if kept, err := os.ReadFile(path); err != nil || string(kept) != "first" {
		t.Errorf("kept %q, %v", kept, err)
	}
	only(t, filepath.Dir(path), "state.json")
}
