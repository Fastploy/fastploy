// SPDX-License-Identifier: Apache-2.0
// Portions adapted from Databasus. Modified by Fastploy for Cluster-local
// execution, Fastploy artifact encryption, and customer-owned storage.

package physicalpostgres

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

const maxManifestBytes = 64 * 1024 * 1024

var (
	startPointPattern = regexp.MustCompile(`write-ahead log start point:\s+([0-9A-Fa-f]+/[0-9A-Fa-f]+)\s+on timeline\s+(\d+)`)
	stopPointPattern  = regexp.MustCompile(`write-ahead log end point:\s+([0-9A-Fa-f]+/[0-9A-Fa-f]+)`)
)

type Result struct {
	StoredBytes int64
	RawBytes    int64
	// DatabaseBytes is the size of every database of the server as the backup started: what its restore rebuilds,
	// whatever the backup itself holds.
	DatabaseBytes     int64
	SHA256            string
	ObjectCount       int
	ManifestObjectKey string
	TimelineID        string
	WalStart          string
	WalEnd            string
}

type preflightResult struct {
	SystemID      uint64
	DatabaseBytes int64
}

// Backup takes a base backup of the database into store; an incremental one reads its parent's manifest from parent.
func Backup(ctx context.Context, spec run.Spec, store, parent *blob.Store, toolRoot, tempRoot string) (Result, error) {
	if spec.Physical == nil || spec.Action != run.ActionPhysicalBackup {
		return Result{}, errors.New("physical PostgreSQL backup configuration is required")
	}
	major, err := postgresMajor(spec.Database.Version)
	if err != nil || (major < 17 || major > 19) {
		return Result{}, fmt.Errorf("unsupported physical PostgreSQL version: %s", spec.Database.Version)
	}

	workDir, err := os.MkdirTemp(tempRoot, "fastploy-physical-backup-")
	if err != nil {
		return Result{}, fmt.Errorf("create physical backup workspace: %w", err)
	}
	defer os.RemoveAll(workDir)
	if err := os.Chmod(workDir, 0o700); err != nil {
		return Result{}, fmt.Errorf("protect physical backup workspace: %w", err)
	}

	pgpassPath, err := writePgpass(workDir, spec.Database)
	if err != nil {
		return Result{}, err
	}
	binDir := filepath.Join(toolRoot, "postgresql", fmt.Sprintf("postgresql-%d", major), "bin")
	preflight, err := preflight(ctx, filepath.Join(binDir, "psql"), pgpassPath, spec)
	if err != nil {
		return Result{}, err
	}

	if spec.Physical.WALSlotName != "" {
		if err := ensureWALSlot(ctx, filepath.Join(binDir, "psql"), pgpassPath, spec.Database, spec.Physical.WALSlotName, ""); err != nil {
			return Result{}, err
		}
	}

	parentManifestPath := ""
	if spec.Physical.Type == "INCREMENTAL" {
		parentManifestPath = filepath.Join(workDir, "parent_backup_manifest")
		parentID := uuid.MustParse(spec.Physical.ParentArtifactID)
		if parent == nil {
			return Result{}, errors.New("an incremental backup needs the storage its parent is read from")
		}
		if err := downloadManifest(
			ctx,
			parent,
			parentID,
			spec.Physical.ParentManifestObjectKey,
			spec.RecoveryKey,
			parentManifestPath,
		); err != nil {
			return Result{}, err
		}
	}

	command, err := basebackupCommand(
		filepath.Join(binDir, "pg_basebackup"),
		pgpassPath,
		spec,
		parentManifestPath,
	)
	if err != nil {
		return Result{}, err
	}
	var files []manifestFileEntry
	var backupResult pipeline.BackupResult
	backupErr := withBackupSlot(ctx, filepath.Join(binDir, "psql"), pgpassPath, spec, func() error {
		var streamErr error
		backupResult, streamErr = pipeline.Backup(ctx, pipeline.BackupInput{
			ArtifactID:  spec.ArtifactUUID(),
			Codec:       pipeline.CodecZstd,
			Command:     command,
			ObjectKey:   spec.ObjectKey,
			RecoveryKey: spec.RecoveryKey,
			Store:       store,
			ObserveRaw: func(reader io.Reader) error {
				var observeErr error
				files, observeErr = walkTarForManifest(reader)
				return observeErr
			},
		})
		return streamErr
	})
	if backupErr != nil {
		return Result{}, backupErr
	}

	start, stop, timeline, err := parseBackupCoordinates(backupResult.Stderr)
	if err != nil {
		cleanupCtx := context.WithoutCancel(ctx)
		_ = store.Delete(cleanupCtx, spec.ObjectKey)
		return Result{}, err
	}
	manifest, err := serializeManifest(serializeManifestInput{
		Files: files, SystemID: preflight.SystemID, TimelineID: timeline, StartLSN: start, StopLSN: stop,
	})
	if err != nil {
		_ = store.Delete(context.WithoutCancel(ctx), spec.ObjectKey)
		return Result{}, fmt.Errorf("build backup manifest: %w", err)
	}
	_, manifestErr := putEncrypted(
		ctx,
		store,
		spec.ArtifactUUID(),
		spec.Physical.ManifestObjectKey,
		spec.RecoveryKey,
		strings.NewReader(string(manifest)),
	)
	if manifestErr != nil {
		cleanupCtx := context.WithoutCancel(ctx)
		_ = store.Delete(cleanupCtx, spec.ObjectKey)
		_ = store.Delete(cleanupCtx, spec.Physical.ManifestObjectKey)
		return Result{}, fmt.Errorf("upload backup manifest: %w", manifestErr)
	}

	return Result{
		StoredBytes:       backupResult.StoredBytes,
		RawBytes:          backupResult.RawBytes,
		DatabaseBytes:     preflight.DatabaseBytes,
		SHA256:            backupResult.SHA256,
		ObjectCount:       backupResult.Objects,
		ManifestObjectKey: spec.Physical.ManifestObjectKey,
		TimelineID:        timeline,
		WalStart:          start,
		WalEnd:            stop,
	}, nil
}

func basebackupCommand(
	binary string,
	pgpassPath string,
	spec run.Spec,
	parentManifestPath string,
) (pipeline.Command, error) {
	if _, err := exec.LookPath(binary); err != nil {
		return pipeline.Command{}, fmt.Errorf("pg_basebackup binary not found: %w", err)
	}
	args := []string{
		"--pgdata=-",
		"--format=tar",
		"--wal-method=fetch",
		"--checkpoint=fast",
		"--no-manifest",
		"--label=fastploy-" + spec.RunID,
		"--no-password",
		"--verbose",
		"-h", spec.Database.Host,
		"-p", strconv.Itoa(spec.Database.Port),
		"-U", spec.Database.Username,
	}
	if parentManifestPath != "" {
		args = append(args, "--incremental="+parentManifestPath)
	}
	return pipeline.Command{
		Binary: binary,
		Args:   args,
		Env: []string{
			"PGPASSFILE=" + pgpassPath,
			"PGCONNECT_TIMEOUT=30",
			"PGSSLMODE=" + normalizedSSLMode(spec.Database.SSLMode),
			"LC_ALL=C.UTF-8",
			"LANG=C.UTF-8",
		},
	}, nil
}

func preflight(ctx context.Context, psqlBinary, pgpassPath string, spec run.Spec) (preflightResult, error) {
	query := "SELECT current_setting('summarize_wal'), (SELECT count(*) FROM pg_tablespace WHERE spcname NOT IN ('pg_default','pg_global')), system_identifier, pg_is_in_recovery(), (SELECT sum(pg_database_size(oid)) FROM pg_database) FROM pg_control_system()"
	command := exec.CommandContext(
		ctx,
		psqlBinary,
		"--no-password",
		"-h", spec.Database.Host,
		"-p", strconv.Itoa(spec.Database.Port),
		"-U", spec.Database.Username,
		"-d", spec.Database.Name,
		"-At", "-F", "|", "-c", query,
	)
	command.Env = append(os.Environ(),
		"PGPASSFILE="+pgpassPath,
		"PGCONNECT_TIMEOUT=30",
		"PGSSLMODE="+normalizedSSLMode(spec.Database.SSLMode),
		"LC_ALL=C.UTF-8",
		"LANG=C.UTF-8",
	)
	output, err := command.CombinedOutput()
	if err != nil {
		return preflightResult{}, fmt.Errorf("physical backup preflight failed: %w: %s", err, strings.TrimSpace(string(output)))
	}
	parts := strings.Split(strings.TrimSpace(string(output)), "|")
	if len(parts) != 5 {
		return preflightResult{}, errors.New("physical backup preflight returned an invalid response")
	}
	if parts[3] != "f" {
		return preflightResult{}, errors.New("the database is still recovering and takes no backup until it accepts writes")
	}
	if parts[1] != "0" {
		return preflightResult{}, errors.New("physical backups do not support user-defined PostgreSQL tablespaces")
	}
	if spec.Physical.Type == "INCREMENTAL" && parts[0] != "on" {
		return preflightResult{}, errors.New("incremental physical backups require summarize_wal=on")
	}
	systemID, err := strconv.ParseUint(parts[2], 10, 64)
	if err != nil || systemID == 0 {
		return preflightResult{}, errors.New("physical backup preflight returned an invalid system identifier")
	}
	databaseBytes, err := strconv.ParseInt(parts[4], 10, 64)
	if err != nil || databaseBytes <= 0 {
		return preflightResult{}, errors.New("physical backup preflight returned an invalid database size")
	}
	return preflightResult{SystemID: systemID, DatabaseBytes: databaseBytes}, nil
}

func withBackupSlot(
	ctx context.Context,
	psqlBinary, pgpassPath string,
	spec run.Spec,
	operation func() error,
) error {
	slot := spec.Physical.SlotName
	if err := runPSQL(ctx, psqlBinary, pgpassPath, spec.Database,
		"SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '"+slot+"'; "+
			"SELECT pg_create_physical_replication_slot('"+slot+"', true);"); err != nil {
		return fmt.Errorf("create physical backup replication slot: %w", err)
	}
	defer func() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = runPSQL(cleanupCtx, psqlBinary, pgpassPath, spec.Database,
			"SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE slot_name = '"+slot+"'")
	}()
	return operation()
}

func runPSQL(ctx context.Context, binary, pgpassPath string, database run.Database, query string) error {
	_, err := queryPSQL(ctx, binary, pgpassPath, database, query)
	return err
}

// queryPSQL runs query and answers what it printed, unaligned and without headers, trimmed.
func queryPSQL(ctx context.Context, binary, pgpassPath string, database run.Database, query string) (string, error) {
	command := exec.CommandContext(ctx, binary, "--no-password", "-h", database.Host, "-p", strconv.Itoa(database.Port), "-U", database.Username, "-d", database.Name, "-v", "ON_ERROR_STOP=1", "-At", "-c", query)
	command.Env = append(os.Environ(), "PGPASSFILE="+pgpassPath, "PGCONNECT_TIMEOUT=30", "PGSSLMODE="+normalizedSSLMode(database.SSLMode), "LC_ALL=C.UTF-8", "LANG=C.UTF-8")
	var stdout, stderr strings.Builder
	command.Stdout, command.Stderr = &stdout, &stderr
	if err := command.Run(); err != nil {
		return "", fmt.Errorf("%w: %s", err, strings.TrimSpace(stderr.String()))
	}
	return strings.TrimSpace(stdout.String()), nil
}

func downloadManifest(
	ctx context.Context,
	store *blob.Store,
	artifactID uuid.UUID,
	key string,
	recoveryKey string,
	outputPath string,
) error {
	encrypted, err := store.Open(ctx, key)
	if err != nil {
		return fmt.Errorf("open parent backup manifest: %w", err)
	}
	defer encrypted.Close()
	decrypted, err := cryptostream.NewReader(encrypted, recoveryKey, artifactID)
	if err != nil {
		return fmt.Errorf("decrypt parent backup manifest: %w", err)
	}
	file, err := os.OpenFile(outputPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("create parent backup manifest: %w", err)
	}
	written, copyErr := io.Copy(file, io.LimitReader(decrypted, maxManifestBytes+1))
	closeErr := file.Close()
	if written > maxManifestBytes {
		return errors.New("parent backup manifest exceeds 64 MiB")
	}
	if copyErr != nil || closeErr != nil {
		return errors.Join(copyErr, closeErr)
	}
	return nil
}

func putEncrypted(
	ctx context.Context,
	store *blob.Store,
	artifactID uuid.UUID,
	key string,
	recoveryKey string,
	source io.Reader,
) (blob.PutResult, error) {
	reader, writer := io.Pipe()
	written := make(chan error, 1)
	go func() {
		encrypted, err := cryptostream.NewWriter(writer, recoveryKey, artifactID)
		if err == nil {
			_, err = io.Copy(encrypted, source)
		}
		if encrypted != nil {
			err = errors.Join(err, encrypted.Close())
		}
		_ = writer.CloseWithError(err)
		written <- err
	}()
	result, storeErr := store.Put(ctx, key, reader)
	_ = reader.CloseWithError(storeErr)
	writeErr := <-written
	return result, errors.Join(storeErr, writeErr)
}

func writePgpass(dir string, database run.Database) (string, error) {
	path := filepath.Join(dir, "pgpass")
	line := strings.Join([]string{
		escapePgpass(database.Host),
		strconv.Itoa(database.Port),
		"*",
		escapePgpass(database.Username),
		escapePgpass(database.Password),
	}, ":") + "\n"
	if err := os.WriteFile(path, []byte(line), 0o600); err != nil {
		return "", fmt.Errorf("write PostgreSQL credential file: %w", err)
	}
	return path, nil
}

func parseBackupCoordinates(stderr string) (start, stop, timeline string, err error) {
	startMatch := startPointPattern.FindStringSubmatch(stderr)
	stopMatch := stopPointPattern.FindStringSubmatch(stderr)
	if len(startMatch) != 3 || len(stopMatch) != 2 {
		return "", "", "", errors.New("pg_basebackup did not report complete WAL coordinates")
	}
	return strings.ToUpper(startMatch[1]), strings.ToUpper(stopMatch[1]), startMatch[2], nil
}

func postgresMajor(version string) (int, error) {
	majorText := strings.SplitN(version, ".", 2)[0]
	return strconv.Atoi(majorText)
}

func normalizedSSLMode(value string) string {
	switch value {
	case "require", "verify-ca", "verify-full":
		return value
	default:
		return "disable"
	}
}

func escapePgpass(value string) string {
	value = strings.ReplaceAll(value, "\r", "")
	value = strings.ReplaceAll(value, "\n", "")
	value = strings.ReplaceAll(value, "\\", "\\\\")
	return strings.ReplaceAll(value, ":", "\\:")
}
