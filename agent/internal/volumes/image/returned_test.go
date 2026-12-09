package image

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"testing"
)

// A returned copy's record and SHA-256 need no loop device: a store on a plain directory answers a copy the Server
// does not hold, hashes an image a crash left in returned/ without its record, answers the record again, and deletes
// the copy with volume.delete.
func TestAReturnedCopyIsHashedKeptAndDeleted(t *testing.T) {
	store, err := Open(Config{Root: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if _, found, err := store.Return(t.Context(), "vol-missing"); err != nil || found {
		t.Fatalf("a copy the Server does not hold: found %v, %v", found, err)
	}
	if _, _, err := store.Return(t.Context(), "../escape"); err == nil {
		t.Fatal("returned a path")
	}
	content := []byte("an XFS image, as the Server kept it")
	if err := os.WriteFile(store.files.returnedImage("vol-1"), content, 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(content)
	record, found, err := store.Return(t.Context(), "vol-1")
	if err != nil || !found || record.SHA256 != hex.EncodeToString(sum[:]) || record.SizeBytes != int64(len(content)) ||
		record.ReturnedAt.IsZero() {
		t.Fatalf("record %+v, found %v, %v", record, found, err)
	}
	again, found, err := store.Return(t.Context(), "vol-1")
	if err != nil || !found || again != record {
		t.Fatalf("asked again: %+v, %v, %v", again, found, err)
	}
	file, kept, err := store.OpenReturned("vol-1")
	if err != nil || kept != record {
		t.Fatalf("open: %+v, %v", kept, err)
	}
	read, err := io.ReadAll(file)
	_ = file.Close()
	if err != nil || string(read) != string(content) {
		t.Fatalf("read %q, %v", read, err)
	}
	if _, _, err := store.OpenReturned("vol-missing"); err == nil {
		t.Fatal("opened a copy that is not there")
	}
	if err := store.DeleteVolume(t.Context(), "vol-1"); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{store.files.returnedImage("vol-1"), store.files.returnedRecord("vol-1")} {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatalf("%s stays: %v", path, err)
		}
	}
}
