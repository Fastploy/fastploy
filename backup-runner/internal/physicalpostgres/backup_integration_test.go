// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"archive/tar"
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

func TestPhysicalBackupRunsFullThenIncrementalAgainstPostgreSQLTools(t *testing.T) {
	toolRoot := t.TempDir()
	tempRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	fixture := physicalTar(t)
	if err := os.WriteFile(filepath.Join(binDir, "fixture.tar"), fixture, 0o600); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(binDir, "psql"), `#!/bin/sh
case "$*" in
  *current_setting*) printf 'on|0|7398123456789012345|f|31457280\n' ;;
esac
`)
	writeExecutable(t, filepath.Join(binDir, "pg_basebackup"), `#!/bin/sh
printf '%s\n' "$@" >> "$(dirname "$0")/args.log"
cat "$(dirname "$0")/fixture.tar"
printf 'pg_basebackup: write-ahead log start point: 0/3000060 on timeline 1\n' >&2
printf 'pg_basebackup: write-ahead log end point: 0/3000220\n' >&2
`)
	backend := blobtest.New()
	store, err := blob.NewStore(backend, blob.Options{PartSize: 64, MaxPartsPerObject: 2})
	if err != nil {
		t.Fatal(err)
	}
	full := backupTestSpec("run-full", "11111111-1111-4111-8111-111111111111")
	fullResult, err := Backup(context.Background(), full, store, nil, toolRoot, tempRoot)
	if err != nil {
		t.Fatal(err)
	}
	if fullResult.TimelineID != "1" || fullResult.WalStart != "0/3000060" || fullResult.WalEnd != "0/3000220" {
		t.Fatalf("unexpected FULL coordinates: %#v", fullResult)
	}
	if fullResult.DatabaseBytes != 31457280 {
		t.Fatalf("the backup says its database is %d bytes", fullResult.DatabaseBytes)
	}
	assertStoredManifest(t, store, full)

	incremental := backupTestSpec("run-incremental", "22222222-2222-4222-8222-222222222222")
	incremental.Physical.Type = "INCREMENTAL"
	incremental.Physical.ParentArtifactID = full.ArtifactID
	incremental.Physical.ParentManifestObjectKey = full.Physical.ManifestObjectKey
	if _, err := Backup(context.Background(), incremental, store, store, toolRoot, tempRoot); err != nil {
		t.Fatal(err)
	}
	assertStoredManifest(t, store, incremental)
	args, err := os.ReadFile(filepath.Join(binDir, "args.log"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(args), "--incremental=") {
		t.Fatalf("incremental pg_basebackup argument missing:\n%s", args)
	}
}

func backupTestSpec(runID, artifactID string) run.Spec {
	objectKey := "organizations/org-a/backup-policies/policy-a/runs/" + runID + "/artifact.data"
	return run.Spec{
		Version: run.SpecVersion, Action: run.ActionPhysicalBackup, Engine: run.EnginePostgreSQL,
		OrganizationID: "org-a", ComputeID: "compute-a", EnvironmentID: "environment-a", PolicyID: "policy-a",
		RunID: runID, ArtifactID: artifactID, ObjectKey: objectKey, RecoveryKey: "recovery-key",
		Database: run.Database{Host: "postgres", Port: 5432, Name: "app", Username: "postgres", Password: "secret", Version: "18"},
		Storage:  run.Storage{Bucket: "bucket", AccessKey: "key", SecretKey: "secret"},
		Physical: &run.Physical{Type: "FULL", SlotName: "fp_backup_test", ManifestObjectKey: objectKey + ".pg-manifest"},
	}
}

func physicalTar(t *testing.T) []byte {
	t.Helper()
	var output bytes.Buffer
	archive := tar.NewWriter(&output)
	writeTarFile(t, archive, "PG_VERSION", "18\n", time.Now())
	writeTarFile(t, archive, "base/1/123", "real table bytes", time.Now())
	writeTarFile(t, archive, "backup_label", "START WAL LOCATION: 0/3000060", time.Now())
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	return output.Bytes()
}

func writeExecutable(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
}

func assertStoredManifest(t *testing.T, store *blob.Store, spec run.Spec) {
	t.Helper()
	encrypted, err := store.Open(context.Background(), spec.Physical.ManifestObjectKey)
	if err != nil {
		t.Fatal(err)
	}
	defer encrypted.Close()
	decrypted, err := cryptostream.NewReader(encrypted, spec.RecoveryKey, uuid.MustParse(spec.ArtifactID))
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(decrypted)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(body, []byte(`"PostgreSQL-Backup-Manifest-Version": 2`)) || !bytes.Contains(body, []byte(`"Manifest-Checksum"`)) {
		t.Fatalf("invalid PostgreSQL backup manifest:\n%s", body)
	}
}
