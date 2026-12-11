// SPDX-License-Identifier: Apache-2.0
// PostgreSQL-native physical chain restoration adapted from Databasus.

package physicalpostgres

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/klauspost/compress/zstd"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// RestoreResult is what a physical restore recovered: the size of its files, where its replay ended, the timeline it
// then continues on, the time of the last transaction it replayed (zero when it replayed none), and, for a restore
// to the latest data, where the database stopped (empty when it replayed to the end of the archive's usable WAL).
type RestoreResult struct {
	RestoredSize      int64
	RecoveredLSN      string
	RecoveredTimeline string
	RecoveredAt       time.Time
	// CompleteUntil is the time until which the restored database holds every commit: the time asked for, or when its
	// stream last confirmed that the archive held everything, which may be long after its last transaction.
	CompleteUntil time.Time
	StoppedLSN    string
}

// Inspect looks at the recovered database while it runs, reachable at database (a Test restore's report).
type Inspect func(ctx context.Context, database run.Database) error

// Restore rebuilds the database from its chain of base backups, then recovers it with PostgreSQL from the runner's
// own tools: it replays the policy's WAL up to the recovery target, or to its end, promotes, and stops cleanly. The
// WAL ends before the first segment the archive does not hold; a Test restore fails when that one will never come. The
// database's new Volume then holds a database that starts as any other, with nothing left of the restore in it.
// A Test restore (Verify) does the same in a throwaway Volume and calls inspect while the database runs. Everything
// that grows with the database is on that Volume: tempRoot is on the Server's root disk, which a restore never fills.
func Restore(ctx context.Context, spec run.Spec, store *blob.Store, toolRoot, tempRoot string, inspect Inspect) (RestoreResult, error) {
	if spec.PhysicalRestore == nil || spec.Volume == nil || spec.Action != run.ActionPhysicalRestore {
		return RestoreResult{}, errors.New("physical PostgreSQL restore configuration is required")
	}
	major, err := postgresMajor(spec.Database.Version)
	if err != nil || (major < 17 || major > 19) {
		return RestoreResult{}, fmt.Errorf("unsupported physical PostgreSQL version: %s", spec.Database.Version)
	}
	workDir, err := os.MkdirTemp(tempRoot, "fastploy-physical-restore-")
	if err != nil {
		return RestoreResult{}, fmt.Errorf("create physical restore workspace: %w", err)
	}
	defer os.RemoveAll(workDir)
	root := spec.Volume.Path
	output := filepath.Join(root, "data")
	if err := ensureEmptyOutput(output); err != nil {
		return RestoreResult{}, err
	}
	if err := rebuildChain(ctx, spec, store, toolRoot, major, root, output); err != nil {
		return RestoreResult{}, err
	}
	archive := filepath.Join(root, walArchiveFolder)
	defer os.RemoveAll(archive)
	binDir := filepath.Join(toolRoot, "postgresql", fmt.Sprintf("postgresql-%d", major), "bin")
	var target *time.Time
	var stop *stopPoint
	var usable usableWAL
	var complete time.Time
	if spec.PhysicalRestore.IncludeWAL {
		wal := newWALArchive(spec, store)
		if stop, err = stoppedAt(ctx, wal, binDir, workDir); err != nil {
			return RestoreResult{}, err
		}
		if usable, target, complete, err = restoreWAL(ctx, wal, output, archive); err != nil {
			return RestoreResult{}, err
		}
	}
	recovery := newRecovery(binDir, output, workDir, spec)
	recovered, err := recovery.run(ctx, target, inspect)
	if err != nil {
		return RestoreResult{}, err
	}
	if stop != nil {
		if err := reachedStop(recovered, stop, usable); err != nil {
			return RestoreResult{}, err
		}
		recovered.StoppedLSN = stop.text
	}
	if spec.PhysicalRestore.RecoveryTargetTime == "" {
		complete = later(complete, recovered.RecoveredAt)
	}
	recovered.CompleteUntil = complete
	logRecovered(spec, recovered, target, usable)
	if spec.PhysicalRestore.Verify && usable.holed(time.Now()) {
		return RestoreResult{}, fmt.Errorf("%w: segment %s is missing, so this Backup restores no later than WAL %s",
			ErrWALHole, usable.missing.name, recovered.RecoveredLSN)
	}
	if recovered.RecoveredTimeline == "" {
		recovered.RecoveredTimeline = spec.PhysicalRestore.Artifacts[len(spec.PhysicalRestore.Artifacts)-1].TimelineID
	}
	if recovered.RestoredSize, err = directorySize(output); err != nil {
		return RestoreResult{}, err
	}
	return recovered, nil
}

// logRecovered says in the restore's log which point a restore that replayed WAL reached.
func logRecovered(spec run.Spec, recovered RestoreResult, target *time.Time, usable usableWAL) {
	if !spec.PhysicalRestore.IncludeWAL {
		return
	}
	point := usable.end()
	switch {
	case recovered.StoppedLSN != "":
		point = "where the database stopped"
	case target != nil:
		point = target.UTC().Format(time.RFC3339Nano)
	}
	last := "no transaction replayed"
	if !recovered.RecoveredAt.IsZero() {
		last = "its last transaction at " + recovered.RecoveredAt.UTC().Format(time.RFC3339Nano)
	}
	fmt.Fprintf(os.Stderr, "restored to %s: WAL %s, %s\n", point, recovered.RecoveredLSN, last)
}

// walArchiveFolder is where a restore puts the WAL it replays: beside the database's files, on its Volume, and gone
// once the database is recovered.
const walArchiveFolder = ".fastploy-wal"

// chainFolder is where a restore unpacks the base backups it combines: beside the database's files, on its Volume, so
// the combined database shares their blocks instead of copying them.
const chainFolder = ".fastploy-chain"

// rebuildChain extracts the chain's base backups, verifies each against its manifest, and combines an incremental
// chain into output. It combines each incremental backup as soon as it is unpacked and deletes what it came from, so
// the Volume holds the database and one incremental backup at a time rather than the whole chain beside its result.
func rebuildChain(ctx context.Context, spec run.Spec, store *blob.Store, toolRoot string, major int, root, output string) error {
	chain := spec.PhysicalRestore.Artifacts
	workspace := filepath.Join(root, chainFolder)
	defer os.RemoveAll(workspace)
	if err := os.MkdirAll(workspace, 0o700); err != nil {
		return fmt.Errorf("create physical chain directory: %w", err)
	}
	var current string
	for index, artifact := range chain {
		unpacked := filepath.Join(workspace, fmt.Sprintf("chain-%03d", index))
		if err := os.Mkdir(unpacked, 0o700); err != nil {
			return fmt.Errorf("create physical chain directory: %w", err)
		}
		if err := extractArtifact(ctx, store, spec.RecoveryKey, artifact, unpacked); err != nil {
			return err
		}
		if err := verifyBackup(ctx, toolRoot, major, unpacked); err != nil {
			return err
		}
		if current == "" {
			current = unpacked
			continue
		}
		combined := filepath.Join(workspace, fmt.Sprintf("combined-%03d", index))
		if err := combineBackups(ctx, toolRoot, major, []string{current, unpacked}, combined); err != nil {
			return err
		}
		for _, directory := range []string{current, unpacked} {
			if err := os.RemoveAll(directory); err != nil {
				return fmt.Errorf("delete a combined base backup: %w", err)
			}
		}
		current = combined
	}
	if err := os.Rename(current, output); err != nil {
		return fmt.Errorf("move the rebuilt database into place: %w", err)
	}
	return nil
}

// restoreWAL downloads the WAL the restore replays into archive and arms PostgreSQL's archive recovery from it. It
// answers that WAL, the recovery target, nil to replay to the end of the WAL, and the time until which it replays every
// commit, zero when that is not known. Without WAL after the Backup it arms nothing: the Backup then recovers as it was
// taken, which is as far as the archive goes.
func restoreWAL(ctx context.Context, wal *walArchive, output, archive string) (usableWAL, *time.Time, time.Time, error) {
	fail := func(err error) (usableWAL, *time.Time, time.Time, error) { return usableWAL{}, nil, time.Time{}, err }
	// Read before the archive is listed: a live stream goes on, so the archive then holds at least what it confirms.
	confirmed, found, err := wal.confirmation(ctx)
	if err != nil {
		return fail(err)
	}
	usable, err := wal.usable(ctx)
	if err != nil {
		return fail(err)
	}
	tip := wal.spec.PhysicalRestore.Artifacts[len(wal.spec.PhysicalRestore.Artifacts)-1]
	confirmedUntil := func() time.Time {
		if found && usable.holds(tip, confirmed.walPosition) {
			return confirmed.at
		}
		return time.Time{}
	}
	requested := wal.spec.PhysicalRestore.RecoveryTargetTime
	if _, _, err := recoveryTarget(requested, usable, confirmedUntil()); err != nil {
		return fail(err)
	}
	if err := os.MkdirAll(archive, 0o700); err != nil {
		return fail(fmt.Errorf("create WAL restore archive: %w", err))
	}
	if usable, err = wal.download(ctx, usable, archive); err != nil {
		return fail(err)
	}
	target, complete, err := recoveryTarget(requested, usable, confirmedUntil())
	if err != nil {
		return fail(err)
	}
	if len(usable.segments) == 0 {
		return usable, nil, complete, nil
	}
	return usable, target, complete, armRecovery(output, archive, target)
}

// recoveryTarget is the time requested, nil when it is none or the WAL's last commit, and the time until which the
// restore then holds every commit. A time after both the last commit and confirmed, until when the WAL holds everything,
// is refused.
func recoveryTarget(requested string, usable usableWAL, confirmed time.Time) (*time.Time, time.Time, error) {
	if requested == "" {
		return nil, confirmed, nil
	}
	target, err := time.Parse(time.RFC3339, requested)
	if err != nil {
		return nil, time.Time{}, errors.New("invalid PostgreSQL recovery target")
	}
	until := usable.until()
	if target.Equal(until) {
		return nil, target, nil
	}
	if until = later(until, confirmed); !target.After(until) {
		return &target, target, nil
	}
	reached := "no time after the Backup"
	if !until.IsZero() {
		reached = until.UTC().Format(time.RFC3339Nano)
	}
	if usable.missing != nil {
		return nil, time.Time{}, fmt.Errorf("%w: its WAL reaches %s, not the requested time, as segment %s is missing",
			ErrWALHole, reached, usable.missing.name)
	}
	return nil, time.Time{}, fmt.Errorf("the WAL archive reaches %s, not the requested time", reached)
}

// restoreWALObjectRetrying reads a WAL file. The segment in progress is read again when its stream replaced it
// meanwhile, and as it is stored when the stream ended halfway through replacing it: it is whole, as its encryption
// proves, and only its completion manifest is the earlier one.
func restoreWALObjectRetrying(ctx context.Context, store *blob.Store, recoveryKey string, entry walMetadata, output string) error {
	ways := []func(context.Context, string) (io.ReadCloser, error){store.Open}
	if entry.Partial {
		ways = append(ways, store.Open, store.Open, store.OpenHalfReplaced)
	}
	var err error
	for _, open := range ways {
		_ = os.Remove(output)
		if err = restoreWALObject(ctx, open, recoveryKey, entry.ObjectKey, output); err == nil {
			return nil
		}
	}
	return err
}

// recoverySettings are the settings a restore sets in postgresql.auto.conf, and takes out again once the database
// is recovered; an earlier restore's are taken out before.
var recoverySettings = []string{"restore_command", "recovery_target", "recovery_end_command", "recovery_target_action",
	"recovery_target_timeline", "recovery_target_time", "recovery_target_lsn", "recovery_target_xid",
	"recovery_target_name", "recovery_target_inclusive"}

// armRecovery makes PostgreSQL replay the archive's WAL to target, or to its end, and promote.
func armRecovery(output, archive string, target *time.Time) error {
	configuration := "restore_command = 'cp " + archive + "/%f %p'\n" +
		"recovery_target_action = 'promote'\nrecovery_target_timeline = 'latest'\n"
	if target != nil {
		configuration += "recovery_target_time = '" + target.UTC().Format("2006-01-02 15:04:05.999999-07") + "'\n"
	}
	if err := rewriteAutoConf(output, recoverySettings, configuration); err != nil {
		return err
	}
	if err := changeDataDir(output, func(volume *os.Root, data string) error {
		return volume.WriteFile(filepath.Join(data, "recovery.signal"), nil, 0o600)
	}); err != nil {
		return fmt.Errorf("arm PostgreSQL point-in-time recovery: %w", err)
	}
	return nil
}

// changeDataDir calls change with the Volume that holds the data directory output, and the directory's name in it. The
// database's user owns that directory and runs the database's own code while it recovers, so a path there may have
// become a link: the runner, which may be root, reaches no file outside the Volume through one.
func changeDataDir(output string, change func(volume *os.Root, data string) error) error {
	volume, err := os.OpenRoot(filepath.Dir(output))
	if err != nil {
		return err
	}
	defer volume.Close()
	return change(volume, filepath.Base(output))
}

// rewriteAutoConf takes the settings named dropped out of the data directory's postgresql.auto.conf and adds addition.
func rewriteAutoConf(output string, dropped []string, addition string) error {
	return changeDataDir(output, func(volume *os.Root, data string) error {
		path := filepath.Join(data, "postgresql.auto.conf")
		body, err := volume.ReadFile(path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("read PostgreSQL recovery configuration: %w", err)
		}
		var kept strings.Builder
		for _, line := range strings.Split(string(body), "\n") {
			name := strings.TrimSpace(strings.SplitN(line, "=", 2)[0])
			if line != "" && !slices.Contains(dropped, name) {
				kept.WriteString(line + "\n")
			}
		}
		if err := volume.WriteFile(path, []byte(kept.String()+addition), 0o600); err != nil {
			return fmt.Errorf("write PostgreSQL recovery configuration: %w", err)
		}
		return nil
	})
}

func restoreWALObject(ctx context.Context, open func(context.Context, string) (io.ReadCloser, error), recoveryKey, key, output string) error {
	encrypted, err := open(ctx, key)
	if err != nil {
		return fmt.Errorf("open WAL object %s: %w", filepath.Base(key), err)
	}
	defer encrypted.Close()
	id := uuid.NewSHA1(uuid.NameSpaceURL, []byte(key))
	decrypted, err := cryptostream.NewReader(encrypted, recoveryKey, id)
	if err != nil {
		return fmt.Errorf("decrypt WAL object %s: %w", filepath.Base(key), err)
	}
	decoder, err := zstd.NewReader(decrypted)
	if err != nil {
		return fmt.Errorf("decompress WAL object %s: %w", filepath.Base(key), err)
	}
	defer decoder.Close()
	file, err := os.OpenFile(output, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(file, decoder)
	_, authErr := io.Copy(io.Discard, decrypted)
	closeErr := file.Close()
	return errors.Join(copyErr, authErr, closeErr)
}

func parseLSN(value string) (uint64, error) {
	parts := strings.Split(value, "/")
	if len(parts) != 2 {
		return 0, errors.New("invalid PostgreSQL LSN")
	}
	high, highErr := strconv.ParseUint(parts[0], 16, 32)
	low, lowErr := strconv.ParseUint(parts[1], 16, 32)
	if highErr != nil || lowErr != nil {
		return 0, errors.New("invalid PostgreSQL LSN")
	}
	return high<<32 | low, nil
}

func extractArtifact(ctx context.Context, store *blob.Store, recoveryKey string, artifact run.PhysicalRestoreArtifact, destination string) error {
	id := uuid.MustParse(artifact.ArtifactID)
	encrypted, err := store.Open(ctx, artifact.ObjectKey)
	if err != nil {
		return fmt.Errorf("open physical backup artifact: %w", err)
	}
	defer encrypted.Close()
	decrypted, err := cryptostream.NewReader(encrypted, recoveryKey, id)
	if err != nil {
		return fmt.Errorf("decrypt physical backup artifact: %w", err)
	}
	var archiveReader io.Reader = decrypted
	var decoder *zstd.Decoder
	if artifact.Codec == "ZSTD" {
		decoder, err = zstd.NewReader(decrypted)
		if err != nil {
			return fmt.Errorf("decompress physical backup artifact: %w", err)
		}
		defer decoder.Close()
		archiveReader = decoder
	}
	if err := extractTar(archiveReader, destination); err != nil {
		return err
	}
	if _, err := io.Copy(io.Discard, archiveReader); err != nil {
		return err
	}
	if _, err := io.Copy(io.Discard, decrypted); err != nil {
		return err
	}
	manifest, err := store.Open(ctx, artifact.ManifestObjectKey)
	if err != nil {
		return fmt.Errorf("open physical backup manifest: %w", err)
	}
	defer manifest.Close()
	manifestReader, err := cryptostream.NewReader(manifest, recoveryKey, id)
	if err != nil {
		return fmt.Errorf("decrypt physical backup manifest: %w", err)
	}
	file, err := os.OpenFile(filepath.Join(destination, "backup_manifest"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("create physical backup manifest: %w", err)
	}
	written, copyErr := io.Copy(file, io.LimitReader(manifestReader, maxManifestBytes+1))
	closeErr := file.Close()
	if written > maxManifestBytes {
		return errors.New("physical backup manifest exceeds 64 MiB")
	}
	if copyErr != nil || closeErr != nil {
		return errors.Join(copyErr, closeErr)
	}
	return nil
}

func extractTar(reader io.Reader, destination string) error {
	archive := tar.NewReader(reader)
	root, err := filepath.Abs(destination)
	if err != nil {
		return err
	}
	for {
		header, err := archive.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read physical backup archive: %w", err)
		}
		cleanName := filepath.Clean(header.Name)
		if cleanName == "." || filepath.IsAbs(cleanName) || cleanName == ".." || strings.HasPrefix(cleanName, ".."+string(filepath.Separator)) {
			return fmt.Errorf("physical backup contains unsafe path %q", header.Name)
		}
		target := filepath.Join(root, cleanName)
		if target != root && !strings.HasPrefix(target, root+string(filepath.Separator)) {
			return fmt.Errorf("physical backup path escapes restore root: %q", header.Name)
		}
		switch header.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, header.FileInfo().Mode().Perm()); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
				return err
			}
			file, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, header.FileInfo().Mode().Perm())
			if err != nil {
				return err
			}
			written, copyErr := io.CopyN(file, archive, header.Size)
			closeErr := file.Close()
			if copyErr != nil || closeErr != nil || written != header.Size {
				return errors.Join(copyErr, closeErr, fmt.Errorf("extract %q: wrote %d of %d bytes", header.Name, written, header.Size))
			}
		default:
			return fmt.Errorf("physical backup contains unsupported entry type for %q", header.Name)
		}
	}
}

func verifyBackup(ctx context.Context, toolRoot string, major int, directory string) error {
	binary := filepath.Join(toolRoot, "postgresql", fmt.Sprintf("postgresql-%d", major), "bin", "pg_verifybackup")
	command := exec.CommandContext(ctx, binary, "-m", filepath.Join(directory, "backup_manifest"), directory)
	if output, err := command.CombinedOutput(); err != nil {
		return fmt.Errorf("pg_verifybackup rejected physical artifact: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return nil
}

func combineBackups(ctx context.Context, toolRoot string, major int, inputs []string, output string) error {
	binary := filepath.Join(toolRoot, "postgresql", fmt.Sprintf("postgresql-%d", major), "bin", "pg_combinebackup")
	// On a Volume's XFS, the output shares its inputs' blocks.
	args := append([]string{"--copy-file-range", "-o", output}, inputs...)
	command := exec.CommandContext(ctx, binary, args...)
	if result, err := command.CombinedOutput(); err != nil {
		failure := fmt.Errorf("pg_combinebackup failed: %w: %s", err, strings.TrimSpace(string(result)))
		return diskfull.Explain(failure, string(result))
	}
	return nil
}

func ensureEmptyOutput(output string) error {
	if entries, err := os.ReadDir(output); err == nil && len(entries) > 0 {
		return errors.New("physical restore output is not empty")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(output), 0o770); err != nil {
		return err
	}
	return nil
}

func directorySize(root string) (int64, error) {
	var total int64
	err := filepath.Walk(root, func(_ string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			total += info.Size()
		}
		return nil
	})
	return total, err
}
