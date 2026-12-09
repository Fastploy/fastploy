// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"archive/tar"
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestExtractTarRejectsTraversalAndLinks(t *testing.T) {
	t.Parallel()
	for _, header := range []*tar.Header{
		{Name: "../outside", Typeflag: tar.TypeReg, Mode: 0o600},
		{Name: "link", Typeflag: tar.TypeSymlink, Linkname: "/etc/passwd"},
	} {
		var payload bytes.Buffer
		archive := tar.NewWriter(&payload)
		if err := archive.WriteHeader(header); err != nil {
			t.Fatal(err)
		}
		if err := archive.Close(); err != nil {
			t.Fatal(err)
		}
		if err := extractTar(&payload, t.TempDir()); err == nil {
			t.Fatalf("unsafe archive entry %q was accepted", header.Name)
		}
	}
}

func TestExtractTarWritesRegularFilesInsideRestoreRoot(t *testing.T) {
	t.Parallel()
	var payload bytes.Buffer
	archive := tar.NewWriter(&payload)
	body := []byte("18\n")
	if err := archive.WriteHeader(&tar.Header{Name: "data/PG_VERSION", Typeflag: tar.TypeReg, Mode: 0o600, Size: int64(len(body))}); err != nil {
		t.Fatal(err)
	}
	if _, err := archive.Write(body); err != nil {
		t.Fatal(err)
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	if err := extractTar(&payload, root); err != nil {
		t.Fatal(err)
	}
	result, err := os.ReadFile(filepath.Join(root, "data", "PG_VERSION"))
	if err != nil || !bytes.Equal(result, body) {
		t.Fatalf("restored file = %q, error = %v", result, err)
	}
}
