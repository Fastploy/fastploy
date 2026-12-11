// SPDX-License-Identifier: Apache-2.0

package application

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/klauspost/compress/zstd"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/physicalpostgres"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
	"github.com/fastploy/fastploy/backup-runner/internal/smallfs"
)

const mebibyte = 1 << 20

func requireCode(t *testing.T, err error, want ErrorCode) {
	t.Helper()
	var failure *ExecutionError
	if !errors.As(err, &failure) || failure.Code != want {
		t.Fatalf("ended as %v (%v), want %s", err, errors.Unwrap(err), want)
	}
}

func TestARestoreThatFillsTheVolumeSaysItsDiskIsFull(t *testing.T) {
	source := t.TempDir()
	content := make([]byte, 12*mebibyte)
	_, _ = rand.Read(content)
	if err := os.WriteFile(filepath.Join(source, "uploads.bin"), content, 0o640); err != nil {
		t.Fatal(err)
	}
	executor := Executor{Backend: blobtest.New(), TempRoot: t.TempDir()}
	if _, err := executor.Execute(context.Background(), volumeSpec(run.ActionBackup, source)); err != nil {
		t.Fatal(err)
	}
	_, err := executor.Execute(context.Background(), volumeSpec(run.ActionRestore, smallfs.New(t, 8)))
	requireCode(t, err, ErrorDiskFull)
}

// storeEncrypted stores body as the Backup artifactID under key, encrypted as the runner writes one.
func storeEncrypted(t *testing.T, store *blob.Store, key, recoveryKey, artifactID string, body []byte) {
	t.Helper()
	var encrypted bytes.Buffer
	writer, err := cryptostream.NewWriter(&encrypted, recoveryKey, uuid.MustParse(artifactID))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(body); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Put(context.Background(), key, &encrypted); err != nil {
		t.Fatal(err)
	}
}

// baseBackup is a base backup of one file of megabytes, compressed as the runner stores one.
func baseBackup(t *testing.T, megabytes int) []byte {
	t.Helper()
	var archive bytes.Buffer
	writer := tar.NewWriter(&archive)
	body := make([]byte, megabytes*mebibyte)
	_, _ = rand.Read(body)
	header := &tar.Header{Name: "base/1/1", Typeflag: tar.TypeReg, Mode: 0o600, Size: int64(len(body))}
	if err := writer.WriteHeader(header); err != nil {
		t.Fatal(err)
	}
	if _, err := writer.Write(body); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	encoder, err := zstd.NewWriter(nil)
	if err != nil {
		t.Fatal(err)
	}
	return encoder.EncodeAll(archive.Bytes(), nil)
}

// physicalRestoreSpec is a restore of a chain of base backups of megabytes each, stored in backend, into the Volume at
// volume.
func physicalRestoreSpec(t *testing.T, backend blob.Backend, megabytes, backups int, volume string) run.Spec {
	t.Helper()
	store, err := blob.NewStore(backend, blob.Options{})
	if err != nil {
		t.Fatal(err)
	}
	spec := testSpec()
	spec.Action = run.ActionPhysicalRestore
	spec.Volume = &run.Volume{Path: volume}
	spec.PhysicalRestore = &run.PhysicalRestore{OwnerUID: 70, OwnerGID: 70}
	for index := range backups {
		kind, id := "INCREMENTAL", uuid.NewString()
		key := fmt.Sprintf("organizations/org-a/backup-policies/policy-a/runs/run-%d/artifact.data", index)
		if index == 0 {
			kind = "FULL"
		}
		if index == backups-1 {
			id, key = spec.ArtifactID, spec.ObjectKey
		}
		spec.PhysicalRestore.Artifacts = append(spec.PhysicalRestore.Artifacts, run.PhysicalRestoreArtifact{
			Type: kind, ArtifactID: id, ObjectKey: key, ManifestObjectKey: key + ".pg-manifest", Codec: "ZSTD",
			TimelineID: "1", WALEnd: "0/3000000", CompletedAt: time.Now().UTC().Format(time.RFC3339),
		})
		storeEncrypted(t, store, key, spec.RecoveryKey, id, baseBackup(t, megabytes))
		storeEncrypted(t, store, key+".pg-manifest", spec.RecoveryKey, id, []byte("{}"))
	}
	return spec
}

func TestAPhysicalRestoreThatFillsTheVolumeSaysItsDiskIsFull(t *testing.T) {
	backend := blobtest.New()
	executor := Executor{Backend: backend, ToolRoot: t.TempDir(), TempRoot: t.TempDir()}
	_, err := executor.Execute(context.Background(), physicalRestoreSpec(t, backend, 12, 1, smallfs.New(t, 8)))
	requireCode(t, err, ErrorDiskFull)
}

// postgresTools writes stand-ins for PostgreSQL's tools. pg_combinebackup moves its inputs' files into its output, as a
// Volume's XFS shares their blocks, and postgres is recovered at once.
func postgresTools(t *testing.T) string {
	t.Helper()
	toolRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(binDir, "pg_verifybackup"), "#!/bin/sh\nexit 0")
	writeExecutable(t, filepath.Join(binDir, "pg_combinebackup"), `#!/bin/sh
set -e
while [ "$1" != "-o" ]; do shift; done
output="$2"
shift 2
mkdir -p "$output/base/1"
for input in "$@"; do mv -f "$input/base/1/1" "$output/base/1/1"; done`)
	writeExecutable(t, filepath.Join(binDir, "postgres"), `#!/bin/sh
trap 'echo "database system is shut down" >&2; exit 0' INT
echo "database system is ready to accept connections" >&2
while :; do sleep 0.05; done`)
	return toolRoot
}

func TestAPhysicalRestoreFillsOnlyItsVolumeAndWithOneIncrementalBackupAtATime(t *testing.T) {
	backend := blobtest.New()
	root, volume := smallfs.New(t, 4), smallfs.New(t, 16)
	executor := Executor{Backend: backend, ToolRoot: postgresTools(t), TempRoot: root}
	// The chain's 24 MB fit neither the Volume at once nor the Server's root disk at all.
	result, err := executor.Execute(context.Background(), physicalRestoreSpec(t, backend, 6, 4, volume))
	if err != nil {
		t.Fatalf("the restore failed: %v (%v)", err, errors.Unwrap(err))
	}
	if result.RestoredSize < 6*mebibyte || result.RestoredSize > 7*mebibyte {
		t.Fatalf("restored %d bytes", result.RestoredSize)
	}
	entries, err := os.ReadDir(volume)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() != "data" && strings.HasPrefix(entry.Name(), ".fastploy") {
			t.Errorf("the restore left %s on the Volume", entry.Name())
		}
	}
	if left, _ := filepath.Glob(filepath.Join(root, "fastploy-*")); len(left) > 0 {
		t.Errorf("the restore left %v on the root disk", left)
	}
}

// filledDatabase is a Test restore whose throwaway database fills the Volume it writes, after which its tool runs then.
func filledDatabase(t *testing.T, then string) error {
	t.Helper()
	volume := smallfs.New(t, 48)
	toolRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(binDir, "pg_dump"), "#!/bin/sh\nprintf dump")
	writeExecutable(t, filepath.Join(binDir, "psql"), "#!/bin/sh\nprintf ''")
	writeExecutable(t, filepath.Join(binDir, "pg_restore"), fmt.Sprintf(
		"#!/bin/sh\ncat >/dev/null\nhead -c 33554432 /dev/zero >'%s/wal'\n%s", volume, then))
	executor := Executor{Backend: blobtest.New(), ToolRoot: toolRoot, TempRoot: t.TempDir(),
		DatabaseReadinessTimeout: time.Second, DatabaseReadinessRetry: 10 * time.Millisecond}
	spec := testSpec()
	spec.Database.Host, spec.Database.Port = "127.0.0.1", startTestDatabase(t)
	if _, err := executor.Execute(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	spec.Action, spec.Volume = run.ActionVerify, &run.Volume{Path: volume}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	_, err := executor.Execute(ctx, spec)
	if ctx.Err() != nil {
		t.Fatal("the Test restore waited for room that never came")
	}
	return err
}

func TestATestRestoreWhoseDatabaseStopsAtAFullVolumeSaysItsDiskIsFull(t *testing.T) {
	requireCode(t, filledDatabase(t, "echo 'server closed the connection unexpectedly' >&2\nexit 1"), ErrorDiskFull)
}

func TestATestRestoreWhoseDatabaseWaitsForRoomEnds(t *testing.T) {
	requireCode(t, filledDatabase(t, "exec sleep 600"), ErrorDiskFull)
}

func TestADatabaseWhoseDiskFillsDuringItsRestoreSaysSo(t *testing.T) {
	toolRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// More than a pipe holds, so the runner still writes when the tool gives up.
	writeExecutable(t, filepath.Join(binDir, "pg_dump"), "#!/bin/sh\nhead -c 4194304 /dev/urandom")
	writeExecutable(t, filepath.Join(binDir, "psql"), "#!/bin/sh\nprintf ''")
	writeExecutable(t, filepath.Join(binDir, "pg_restore"), "#!/bin/sh\nhead -c 1 >/dev/null\n"+
		"echo 'ERROR:  could not extend file \"base/5/1\": No space left on device' >&2\nexit 1")
	executor := Executor{Backend: blobtest.New(), ToolRoot: toolRoot, TempRoot: t.TempDir(),
		DatabaseReadinessTimeout: time.Second, DatabaseReadinessRetry: 10 * time.Millisecond}
	spec := testSpec()
	spec.Database.Host, spec.Database.Port = "127.0.0.1", startTestDatabase(t)
	if _, err := executor.Execute(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	for action, volume := range map[run.Action]*run.Volume{run.ActionVerify: {Path: t.TempDir()}, run.ActionRestore: nil} {
		spec.Action, spec.Volume = action, volume
		_, err := executor.Execute(context.Background(), spec)
		requireCode(t, err, ErrorDiskFull)
	}
	writeExecutable(t, filepath.Join(binDir, "pg_restore"), "#!/bin/sh\nhead -c 1 >/dev/null\necho 'ERROR:  boom' >&2\nexit 1")
	spec.Action, spec.Volume = run.ActionRestore, nil
	_, err := executor.Execute(context.Background(), spec)
	requireCode(t, err, ErrorDatabaseCommand)
}

func TestAFullDiskHidesNoOtherCause(t *testing.T) {
	full := fmt.Errorf("write: %w", syscall.ENOSPC)
	for want, err := range map[ErrorCode]error{
		ErrorWALGap:         errors.Join(physicalpostgres.ErrWALGap, full),
		ErrorWALNotArchived: errors.Join(physicalpostgres.ErrStopNotArchived, full),
		ErrorStorage:        errors.Join(pipeline.ErrStorageFailed, io.ErrUnexpectedEOF),
		ErrorDiskFull:       errors.Join(pipeline.ErrCommandFailed, full),
	} {
		requireCode(t, executionError(err), want)
	}
	requireCode(t, volumeError(full), ErrorDiskFull)
	requireCode(t, volumeError(io.ErrUnexpectedEOF), ErrorStorage)
}
