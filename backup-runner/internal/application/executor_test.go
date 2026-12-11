// SPDX-License-Identifier: Apache-2.0

package application

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
	"github.com/fastploy/fastploy/backup-runner/internal/physicalpostgres"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

func TestExecutionErrorPrefersDatabaseFailureWhenStorageCancellationIsSecondary(t *testing.T) {
	err := executionError(errors.Join(pipeline.ErrStorageFailed, pipeline.ErrCommandFailed))
	var executionErr *ExecutionError
	if !errors.As(err, &executionErr) {
		t.Fatalf("expected ExecutionError, got %T", err)
	}
	if executionErr.Code != ErrorDatabaseCommand {
		t.Fatalf("expected %s, got %s", ErrorDatabaseCommand, executionErr.Code)
	}
}

func TestExecutionErrorPrefersStorageFailureWhenUploadCancelsCommand(t *testing.T) {
	storageFailure := errors.New("DNS lookup failed for storage endpoint")
	for _, joined := range []error{
		errors.Join(pipeline.ErrStorageFailed, storageFailure, pipeline.ErrCommandFailed, pipeline.ErrCommandCanceled),
		errors.Join(pipeline.ErrCommandFailed, pipeline.ErrCommandCanceled, errors.Join(pipeline.ErrStorageFailed, storageFailure)),
	} {
		err := executionError(joined)
		var executionErr *ExecutionError
		if !errors.As(err, &executionErr) || executionErr.Code != ErrorStorage {
			t.Fatalf("expected %s, got %v", ErrorStorage, err)
		}
		if !errors.Is(err, storageFailure) {
			t.Fatal("classification discarded the causal storage error")
		}
		if strings.Contains(err.Error(), storageFailure.Error()) {
			t.Fatal("public classification exposed the underlying storage endpoint error")
		}
	}
}

func TestExecuteBackupCommitsSanitizedMetadataAndRestoreStreamsItBack(t *testing.T) {
	toolRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(binDir, "pg_dump"), "#!/bin/sh\nprintf 'database-backup-payload'")
	restoredFile := filepath.Join(t.TempDir(), "restored.dump")
	writeExecutable(t, filepath.Join(binDir, "pg_restore"), "#!/bin/sh\ncat > '"+restoredFile+"'")
	writeExecutable(t, filepath.Join(binDir, "psql"),
		"#!/bin/sh\ncase \"$*\" in *pg_extension*) printf 'citext,pgcrypto\\n' ;; *) printf '1\\t1\\t23\\n' ;; esac")

	backend := blobtest.New()
	spec := testSpec()
	spec.SourceIdentityFingerprint = strings.Repeat("a", 64)
	databasePort := startTestDatabase(t)
	executor := Executor{
		Backend: backend, ToolRoot: toolRoot, TempRoot: t.TempDir(),
		DatabaseReadinessTimeout: time.Second, DatabaseReadinessRetry: 10 * time.Millisecond,
	}
	spec.Database.Host = "127.0.0.1"
	spec.Database.Port = databasePort
	result, err := executor.Execute(context.Background(), spec)
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != StatusCompleted || result.StoredBytes == 0 || result.SHA256 == "" ||
		strings.Join(result.Extensions, ",") != "citext,pgcrypto" {
		t.Fatalf("unexpected backup result: %+v", result)
	}
	metadata, _ := backend.Object(metadataObjectKey(spec.ObjectKey))
	for _, secret := range []string{spec.Database.Password, spec.RecoveryKey, spec.Storage.SecretKey} {
		if bytes.Contains(metadata, []byte(secret)) {
			t.Fatalf("secret exposed in artifact metadata: %q", secret)
		}
	}
	var metadataFields map[string]json.RawMessage
	if err := json.Unmarshal(metadata, &metadataFields); err != nil {
		t.Fatalf("decode artifact metadata: %v", err)
	}
	if string(metadataFields["computeId"]) != `"compute-a"` {
		t.Fatalf("artifact computeId = %s, want source compute ID", metadataFields["computeId"])
	}
	if string(metadataFields["sourceIdentityFingerprint"]) != `"`+spec.SourceIdentityFingerprint+`"` {
		t.Fatal("artifact metadata lost source identity fingerprint")
	}
	if _, exists := metadataFields["clusterId"]; exists {
		t.Fatal("artifact metadata contains obsolete clusterId field")
	}
	if !bytes.Contains(metadata, []byte(`"hmacSha256"`)) {
		t.Fatalf("metadata is not authenticated: %s", metadata)
	}

	spec.Action = run.ActionRestore
	if _, err := executor.Execute(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	restored, err := os.ReadFile(restoredFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(restored) != "database-backup-payload" {
		t.Fatalf("restored payload = %q", restored)
	}

	spec.Action, spec.Volume = run.ActionVerify, &run.Volume{Path: t.TempDir()}
	verification, err := executor.Execute(context.Background(), spec)
	if err != nil {
		t.Fatal(err)
	}
	if !verification.RestoreVerified || verification.TableCount != 1 || verification.RestoredSize != 23 ||
		strings.Join(verification.Extensions, ",") != "citext,pgcrypto" {
		t.Fatalf("unexpected restore verification: %+v", verification)
	}

}

func TestExecutionErrorExposesCodeWithoutSensitiveCause(t *testing.T) {
	toolRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(binDir, "pg_dump"), "#!/bin/sh\necho 'sensitive query text' >&2\nexit 1")

	databasePort := startTestDatabase(t)
	executor := Executor{
		Backend: blobtest.New(), ToolRoot: toolRoot, TempRoot: t.TempDir(),
		DatabaseReadinessTimeout: time.Second, DatabaseReadinessRetry: 10 * time.Millisecond,
	}
	spec := testSpec()
	spec.Database.Host = "127.0.0.1"
	spec.Database.Port = databasePort
	_, err := executor.Execute(context.Background(), spec)
	var executionErr *ExecutionError
	if !errors.As(err, &executionErr) {
		t.Fatalf("expected ExecutionError, got %v", err)
	}
	if executionErr.Code != ErrorDatabaseCommand {
		t.Fatalf("error code = %s", executionErr.Code)
	}
	if strings.Contains(executionErr.Error(), "sensitive query text") {
		t.Fatalf("public error leaked database stderr: %s", executionErr.Error())
	}
}

func startTestDatabase(t *testing.T) int {
	t.Helper()
	port, _ := startFakePostgres(t, func(int64) []byte { return authenticationOK })
	return port
}

func testSpec() run.Spec {
	return run.Spec{
		Version:        run.SpecVersion,
		Action:         run.ActionBackup,
		Engine:         run.EnginePostgreSQL,
		OrganizationID: "org-a",
		ComputeID:      "compute-a",
		EnvironmentID:  "environment-a",
		PolicyID:       "policy-a",
		RunID:          "run-a",
		ArtifactID:     "dd501358-dbb6-4d87-a087-7b4cb35b1f5c",
		ObjectKey:      "organizations/org-a/backup-policies/policy-a/runs/run-a/artifact.data",
		RecoveryKey:    "recovery-key",
		Database: run.Database{
			Host: "postgres", Port: 5432, Name: "app", Username: "backup", Password: "database-secret", Version: "18",
		},
		Storage: run.Storage{
			Endpoint: "https://storage.example.com", Region: "auto", Bucket: "backup", AccessKey: "access", SecretKey: "storage-secret", UsePathStyle: true,
		},
	}
}

func writeExecutable(t *testing.T, fileName, body string) {
	t.Helper()
	if err := os.WriteFile(fileName, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestWhatStopsAWALStreamOrARestoreOfItsArchiveHasItsOwnCode(t *testing.T) {
	for cause, code := range map[error]ErrorCode{
		physicalpostgres.ErrWALGap:          ErrorWALGap,
		physicalpostgres.ErrWALHole:         ErrorWALArchiveHole,
		physicalpostgres.ErrStopNotArchived: ErrorWALNotArchived,
	} {
		var failure *ExecutionError
		if !errors.As(executionError(fmt.Errorf("run: %w", cause)), &failure) || failure.Code != code {
			t.Fatalf("%v ended as %#v, want %s", cause, failure, code)
		}
	}
}

func TestABackupIsCompletedWhenItsMetadataIsCommittedNotWhenItStarted(t *testing.T) {
	toolRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// The dump takes a while, as a real one does.
	writeExecutable(t, filepath.Join(binDir, "pg_dump"), "#!/bin/sh\nsleep 1.2\nprintf 'database-backup-payload'")
	writeExecutable(t, filepath.Join(binDir, "psql"),
		"#!/bin/sh\ncase \"$*\" in *pg_extension*) printf '\\n' ;; *) printf '1\\t1\\t23\\n' ;; esac")
	backend := blobtest.New()
	spec := testSpec()
	spec.Database.Host = "127.0.0.1"
	spec.Database.Port = startTestDatabase(t)
	executor := Executor{
		Backend: backend, ToolRoot: toolRoot, TempRoot: t.TempDir(),
		DatabaseReadinessTimeout: time.Second, DatabaseReadinessRetry: 10 * time.Millisecond,
	}
	started := time.Now()
	result, err := executor.Execute(context.Background(), spec)
	if err != nil {
		t.Fatal(err)
	}
	if result.CompletedAt.Sub(started) < time.Second {
		t.Fatalf("the Backup completed at %s, %s after it started: before its dump ended", result.CompletedAt,
			result.CompletedAt.Sub(started))
	}
	var metadata struct {
		CompletedAt time.Time `json:"completedAt"`
	}
	body, _ := backend.Object(metadataObjectKey(spec.ObjectKey))
	if err := json.Unmarshal(body, &metadata); err != nil {
		t.Fatal(err)
	}
	if !metadata.CompletedAt.Equal(result.CompletedAt) {
		t.Fatalf("the metadata says %s, the result %s", metadata.CompletedAt, result.CompletedAt)
	}
}

// A restore replaces the database: what the Backup lacks, such as a table made after it or the tables an earlier
// restore brought in (which Undo restore must take away), is dropped before pg_restore writes the Backup's objects. A
// Test restore's database is new, so it is not emptied.
func TestRestoreEmptiesThePostgreSQLDatabaseBeforeWritingTheBackup(t *testing.T) {
	toolRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	calls := filepath.Join(t.TempDir(), "calls")
	writeExecutable(t, filepath.Join(binDir, "pg_dump"), "#!/bin/sh\nprintf 'database-backup-payload'")
	writeExecutable(t, filepath.Join(binDir, "pg_restore"), "#!/bin/sh\ncat > /dev/null\necho pg_restore >> '"+calls+"'")
	writeExecutable(t, filepath.Join(binDir, "psql"), "#!/bin/sh\ncase \"$*\" in\n"+
		"*'DROP SCHEMA'*) echo empty >> '"+calls+"' ;;\n"+
		"*pg_extension*) printf '\\n' ;;\n"+
		"*) printf '1\\t1\\t23\\n' ;;\nesac")

	backend := blobtest.New()
	spec := testSpec()
	spec.Database.Host = "127.0.0.1"
	spec.Database.Port = startTestDatabase(t)
	executor := Executor{
		Backend: backend, ToolRoot: toolRoot, TempRoot: t.TempDir(),
		DatabaseReadinessTimeout: time.Second, DatabaseReadinessRetry: 10 * time.Millisecond,
	}
	if _, err := executor.Execute(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		action run.Action
		volume *run.Volume
		want   string
	}{{run.ActionRestore, nil, "empty\npg_restore\n"}, {run.ActionVerify, &run.Volume{Path: t.TempDir()}, "pg_restore\n"}} {
		_ = os.Remove(calls)
		spec.Action, spec.Volume = step.action, step.volume
		if _, err := executor.Execute(context.Background(), spec); err != nil {
			t.Fatal(err)
		}
		got, _ := os.ReadFile(calls)
		if string(got) != step.want {
			t.Fatalf("%s ran %q, want %q", step.action, got, step.want)
		}
	}
}

// A restore empties the database only once its Backup opened: a Backup that is gone or whose manifest is damaged
// leaves the database as it was.
func TestARestoreOfABackupItCannotReadLeavesTheDatabaseAlone(t *testing.T) {
	toolRoot := t.TempDir()
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	calls := filepath.Join(t.TempDir(), "calls")
	writeExecutable(t, filepath.Join(binDir, "pg_restore"), "#!/bin/sh\ncat > /dev/null\necho pg_restore >> '"+calls+"'")
	writeExecutable(t, filepath.Join(binDir, "psql"), "#!/bin/sh\ncase \"$*\" in\n"+
		"*'DROP SCHEMA'*) echo empty >> '"+calls+"' ;;\n"+
		"*) printf '1\\t1\\t23\\n' ;;\nesac")

	spec := testSpec()
	spec.Action = run.ActionRestore
	spec.Database.Host = "127.0.0.1"
	spec.Database.Port = startTestDatabase(t)
	executor := Executor{
		Backend: blobtest.New(), ToolRoot: toolRoot, TempRoot: t.TempDir(),
		DatabaseReadinessTimeout: time.Second, DatabaseReadinessRetry: 10 * time.Millisecond,
	}
	_, err := executor.Execute(context.Background(), spec)
	var failure *ExecutionError
	if !errors.As(err, &failure) || failure.Code != ErrorStorage {
		t.Fatalf("restoring a missing Backup ended with %v, want %s", err, ErrorStorage)
	}
	if got, _ := os.ReadFile(calls); len(got) > 0 {
		t.Fatalf("restoring a missing Backup ran %q against the database, want nothing", got)
	}
}
