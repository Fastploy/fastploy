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

// physicalRestoreSpec is a restore of one base backup of megabytes, stored in backend, into the Volume at volume.
func physicalRestoreSpec(t *testing.T, backend blob.Backend, megabytes int, volume string) run.Spec {
	t.Helper()
	store, err := blob.NewStore(backend, blob.Options{})
	if err != nil {
		t.Fatal(err)
	}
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
	spec := testSpec()
	spec.Action = run.ActionPhysicalRestore
	spec.Volume = &run.Volume{Path: volume}
	spec.PhysicalRestore = &run.PhysicalRestore{OwnerUID: 70, OwnerGID: 70, Artifacts: []run.PhysicalRestoreArtifact{{
		Type: "FULL", ArtifactID: spec.ArtifactID, ObjectKey: spec.ObjectKey,
		ManifestObjectKey: spec.ObjectKey + ".pg-manifest", Codec: "ZSTD", TimelineID: "1", WALEnd: "0/3000000",
		CompletedAt: time.Now().UTC().Format(time.RFC3339),
	}}}
	storeEncrypted(t, store, spec.ObjectKey, spec.RecoveryKey, spec.ArtifactID, encoder.EncodeAll(archive.Bytes(), nil))
	storeEncrypted(t, store, spec.ObjectKey+".pg-manifest", spec.RecoveryKey, spec.ArtifactID, []byte("{}"))
	return spec
}

func TestAPhysicalRestoreThatFillsTheVolumeSaysItsDiskIsFull(t *testing.T) {
	backend := blobtest.New()
	executor := Executor{Backend: backend, ToolRoot: t.TempDir(), TempRoot: t.TempDir()}
	_, err := executor.Execute(context.Background(), physicalRestoreSpec(t, backend, 12, smallfs.New(t, 8)))
	requireCode(t, err, ErrorDiskFull)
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
	for _, action := range []run.Action{run.ActionVerify, run.ActionRestore} {
		spec.Action = action
		_, err := executor.Execute(context.Background(), spec)
		requireCode(t, err, ErrorDiskFull)
	}
	writeExecutable(t, filepath.Join(binDir, "pg_restore"), "#!/bin/sh\nhead -c 1 >/dev/null\necho 'ERROR:  boom' >&2\nexit 1")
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
