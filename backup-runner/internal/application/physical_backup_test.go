// SPDX-License-Identifier: Apache-2.0

package application

import (
	"archive/tar"
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

func TestAContinuousBackupRecordsTheDatabasesExtensionsAsALogicalOneDoes(t *testing.T) {
	toolRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(binDir, "fixture.tar"), basebackupTar(t), 0o600); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(binDir, "psql"), `#!/bin/sh
case "$*" in
  *pg_extension*) printf 'pgcrypto,vector\n' ;;
  *current_setting*) printf 'on|0|7398123456789012345|f|31457280\n' ;;
esac
`)
	writeExecutable(t, filepath.Join(binDir, "pg_basebackup"), `#!/bin/sh
cat "$(dirname "$0")/fixture.tar"
printf 'pg_basebackup: write-ahead log start point: 0/3000060 on timeline 1\n' >&2
printf 'pg_basebackup: write-ahead log end point: 0/3000220\n' >&2
`)
	spec := testSpec()
	spec.Action = run.ActionPhysicalBackup
	spec.Database.Host = "127.0.0.1"
	spec.Database.Port = startTestDatabase(t)
	spec.Physical = &run.Physical{Type: "FULL", SlotName: "fp_backup_test", ManifestObjectKey: spec.ObjectKey + ".pg-manifest"}
	executor := Executor{
		Backend: blobtest.New(), ToolRoot: toolRoot, TempRoot: t.TempDir(),
		DatabaseReadinessTimeout: time.Second, DatabaseReadinessRetry: 10 * time.Millisecond,
	}

	result, err := executor.Execute(context.Background(), spec)

	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(result.Extensions, ",") != "pgcrypto,vector" {
		t.Fatalf("a Full recorded the extensions %q, want pgcrypto,vector", result.Extensions)
	}
}

func basebackupTar(t *testing.T) []byte {
	t.Helper()
	var output bytes.Buffer
	archive := tar.NewWriter(&output)
	for name, body := range map[string]string{
		"PG_VERSION":   "18\n",
		"base/1/123":   "real table bytes",
		"backup_label": "START WAL LOCATION: 0/3000060",
	} {
		header := &tar.Header{Name: name, Mode: 0o600, Size: int64(len(body)), ModTime: time.Now()}
		if err := archive.WriteHeader(header); err != nil {
			t.Fatal(err)
		}
		if _, err := archive.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return output.Bytes()
}
