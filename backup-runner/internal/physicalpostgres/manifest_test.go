// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestWalkTarForManifestHashesFilesAndExcludesRawWAL(t *testing.T) {
	t.Parallel()
	modified := time.Date(2026, time.July, 18, 12, 30, 0, 0, time.UTC)
	var payload bytes.Buffer
	archive := tar.NewWriter(&payload)
	writeTarFile(t, archive, "PG_VERSION", "18\n", modified)
	writeTarFile(t, archive, "base/1/123", "table data", modified)
	writeTarFile(t, archive, "pg_wal/000000010000000000000001", "wal segment", modified)
	writeTarFile(t, archive, "pg_wal/archive_status/000000010000000000000001.done", "", modified)
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}

	files, err := walkTarForManifest(&payload)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 3 {
		t.Fatalf("manifest file count = %d, want 3", len(files))
	}
	if files[1].Path != "base/1/123" || files[1].Size != int64(len("table data")) {
		t.Fatalf("unexpected manifest entry: %+v", files[1])
	}
	digest := sha256.Sum256([]byte("table data"))
	if files[1].ChecksumHex != hex.EncodeToString(digest[:]) {
		t.Fatalf("checksum = %s", files[1].ChecksumHex)
	}
}

func TestSerializeManifestProducesPostgreSQLVersionTwoChecksum(t *testing.T) {
	t.Parallel()
	manifest, err := serializeManifest(serializeManifestInput{
		Files: []manifestFileEntry{{
			Path: "base/1/file\"name", Size: 4,
			ModTime:     time.Date(2026, time.July, 18, 12, 30, 0, 0, time.UTC),
			ChecksumHex: strings.Repeat("a", 64),
		}},
		SystemID: 7398123456789012345, TimelineID: "2", StartLSN: "0/3000060", StopLSN: "0/3000220",
	})
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(manifest, &decoded); err != nil {
		t.Fatalf("manifest is not JSON: %v\n%s", err, manifest)
	}
	checksumMarker := []byte(`"Manifest-Checksum": "`)
	marker := bytes.LastIndex(manifest, checksumMarker)
	if marker < 0 {
		t.Fatal("manifest checksum missing")
	}
	digest := sha256.Sum256(manifest[:marker])
	want := hex.EncodeToString(digest[:])
	if decoded["Manifest-Checksum"] != want {
		t.Fatalf("manifest checksum = %v, want %s", decoded["Manifest-Checksum"], want)
	}
}

func TestParseBackupCoordinatesRequiresBothPoints(t *testing.T) {
	t.Parallel()
	start, stop, timeline, err := parseBackupCoordinates("pg_basebackup: write-ahead log start point: 0/3000060 on timeline 2\npg_basebackup: write-ahead log end point: 0/3000220\n")
	if err != nil {
		t.Fatal(err)
	}
	if start != "0/3000060" || stop != "0/3000220" || timeline != "2" {
		t.Fatalf("coordinates = %s %s %s", start, stop, timeline)
	}
	if _, _, _, err := parseBackupCoordinates("pg_basebackup: write-ahead log start point: 0/1 on timeline 1"); err == nil {
		t.Fatal("incomplete coordinates were accepted")
	}
}

func writeTarFile(t *testing.T, archive *tar.Writer, name, body string, modified time.Time) {
	t.Helper()
	if err := archive.WriteHeader(&tar.Header{Name: name, Mode: 0o600, Size: int64(len(body)), ModTime: modified}); err != nil {
		t.Fatal(err)
	}
	if _, err := archive.Write([]byte(body)); err != nil {
		t.Fatal(err)
	}
}
