// SPDX-License-Identifier: Apache-2.0

package application

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
	"github.com/fastploy/fastploy/backup-runner/internal/engine"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

const (
	// emptyingBytes is the room a database needs to empty itself: it logs what it drops.
	emptyingBytes = 64 << 20
	// defaultRoomSettle is how long the room an emptied database gives back may stay the same before the load starts:
	// MongoDB deletes a dropped collection's files some seconds after its checkpoint.
	defaultRoomSettle = 15 * time.Second
	// restartRounds bounds how often a restore that puts the saved copy back waits for the database again: one that
	// crashed on a full Volume is started again after up to five minutes.
	restartRounds = 12
)

// databaseSize is what the running database holds.
func databaseSize(ctx context.Context, spec run.Spec, plan engine.Plan) (engine.Size, error) {
	if spec.Engine == run.EngineMongoDB {
		return mongoDBSize(ctx, spec.Database)
	}
	return engine.CollectSize(ctx, plan.SizeCommand)
}

// restoreDatabase replaces a running database with the Backup. Its Volume's room is checked before anything in the
// database changes, and kept while the Backup loads: a database that fills its Volume may crash and not start again.
func (e Executor) restoreDatabase(ctx context.Context, spec run.Spec, plan engine.Plan, store *blob.Store) error {
	emptied, loading := false, false
	var guard *roomGuard
	prepare := func(ctx context.Context) error {
		size, err := databaseSize(ctx, spec, plan)
		if err != nil && spec.Dump != nil {
			return &ExecutionError{Code: ErrorDatabaseCommand, cause: err}
		}
		var needed int64
		if spec.Dump != nil {
			if needed, err = requireRoom(spec, size); err != nil {
				return err
			}
		}
		if err := emptyDatabase(ctx, spec, plan); err != nil {
			// PostgreSQL empties in one transaction, and a refused drop changes nothing.
			left, sizeErr := databaseSize(ctx, spec, plan)
			emptied = sizeErr != nil || left.DataBytes < size.DataBytes
			if diskfull.Is(err) {
				return err
			}
			return &ExecutionError{Code: ErrorDatabaseCommand, cause: err}
		}
		emptied = true
		if spec.Dump == nil {
			return nil
		}
		loading = true
		// ClickHouse's restore empties the database itself, and gets the room back before it loads anything.
		if spec.Engine != run.EngineClickHouse {
			if err := e.settleRoom(ctx, spec.Volume.Path, needed); err != nil {
				return err
			}
		}
		room, err := roomOf(spec.Volume.Path)
		if err != nil {
			return err
		}
		guard.stopBelow.Store(min(room.floor(), room.free/2))
		return nil
	}
	load := func(ctx context.Context) error {
		return loadDump(ctx, spec, plan, store, prepare)
	}
	attempt := func() error {
		if spec.Dump == nil {
			return load(ctx)
		}
		// It stops nothing before the database is empty: until then the Volume may be as full as it was.
		guard = guardOf(spec.Volume.Path, 0)
		return whileRoom(ctx, guard, load)
	}
	err := attempt()
	// A database that crashes on its full Volume may take a session just before. Its saved copy goes back once it runs
	// again, or once its Volume is larger, which awaitDatabase asks for.
	for round := 1; err != nil && !loading && spec.Dump != nil && spec.Dump.PutsBack() && round < restartRounds &&
		executionError(err).Code == ErrorDatabaseCommand; round++ {
		if err = e.awaitRestart(ctx, spec); err == nil {
			err = attempt()
		}
	}
	if err == nil {
		return nil
	}
	failure := executionError(err)
	failure.Emptied = emptied
	if spec.Dump != nil && failure.Code == ErrorDiskFull {
		if room, roomErr := roomOf(spec.Volume.Path); roomErr == nil {
			failure.ShortBytes = room.capacity / 4
		}
	}
	return failure
}

// loadDump runs the engine's restore command on the Backup. For PostgreSQL it then gives the roles the database has what
// the dump says they own and were granted: a database holding a Backup without them locks out every App that signs in
// as another role, so failing to fails the restore. A Test restore's database has no other role.
func loadDump(
	ctx context.Context, spec run.Spec, plan engine.Plan, store *blob.Store, prepare func(context.Context) error,
) error {
	input := pipeline.RestoreInput{
		ArtifactID: spec.ArtifactUUID(), Codec: plan.Codec, Command: plan.Command,
		ObjectKey: spec.ObjectKey, RecoveryKey: spec.RecoveryKey, Store: store, Prepare: prepare,
	}
	permissions := plan.Permissions
	if permissions == nil {
		return pipeline.Restore(ctx, input)
	}
	input.Inspect = permissions.Read
	input.Prepare = func(ctx context.Context) error {
		if prepare != nil {
			if err := prepare(ctx); err != nil {
				return err
			}
		}
		return permissions.MakeRoles(ctx)
	}
	loadErr := pipeline.Restore(ctx, input)
	if err := errors.Join(loadErr, permissions.DropRoles(context.WithoutCancel(ctx))); err != nil {
		return err
	}
	if spec.Action != run.ActionRestore {
		return nil
	}
	return permissions.Apply(ctx)
}

func emptyDatabase(ctx context.Context, spec run.Spec, plan engine.Plan) error {
	if spec.Engine == run.EngineMongoDB {
		return dropMongoDBDatabase(ctx, spec.Database)
	}
	return engine.EmptyDatabase(ctx, plan.EmptyCommand)
}

// requireRoom answers the free space the load needs once the database is empty, and refuses when its Volume lacks it,
// for the Backup or for the copy saved first, which goes back when the Backup fails to load.
func requireRoom(spec run.Spec, size engine.Size) (int64, error) {
	room, err := roomOf(spec.Volume.Path)
	if err != nil {
		return 0, &ExecutionError{Code: ErrorInternal, cause: err}
	}
	backup := engine.Dump{DataBytes: spec.Dump.DataBytes, DumpBytes: spec.Dump.DumpBytes}
	needed := engine.LoadRoom(spec.Engine, size.Log, backup)
	if !spec.Dump.PutsBack() {
		saved := engine.Dump{DataBytes: size.DataBytes, DumpBytes: spec.Dump.SavedDumpBytes}
		needed = max(needed, engine.LoadRoom(spec.Engine, size.Log, backup, saved))
	}
	needed += room.floor()
	short := max(needed-room.free-size.DataBytes, emptyingBytes-room.free)
	if short <= 0 || spec.Dump.AnyRoom {
		return needed, nil
	}
	return 0, &ExecutionError{Code: ErrorVolumeTooSmall, ShortBytes: short, cause: fmt.Errorf(
		"the restore needs %d bytes; the Volume has %d free and the database holds %d", needed, room.free, size.DataBytes)}
}

// settleRoom waits until the emptied database gave back the room the load needs, or gives back no more.
func (e Executor) settleRoom(ctx context.Context, path string, needed int64) error {
	settle := e.RoomSettle
	if settle <= 0 {
		settle = defaultRoomSettle
	}
	ticker := time.NewTicker(roomCheckEvery)
	defer ticker.Stop()
	most, since := int64(0), time.Now()
	for {
		room, err := roomFor(path, needed)
		if err != nil {
			return err
		}
		if room.free >= needed {
			return nil
		}
		if room.free > most {
			most, since = room.free, time.Now()
		}
		if time.Since(since) >= settle {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

// awaitRestart waits for a database that just failed: it may still take sessions while it goes down.
func (e Executor) awaitRestart(ctx context.Context, spec run.Spec) error {
	select {
	case <-ctx.Done():
		return &ExecutionError{Code: ErrorDatabaseCommand, cause: ctx.Err()}
	case <-time.After(max(e.DatabaseReadinessRetry, defaultDatabaseReadinessRetry)):
		return e.awaitDatabase(ctx, spec)
	}
}

// awaitDatabase waits until the database takes sessions. One that is down on a full Volume needs a larger one to start,
// and one whose saved copy is put back may still be starting after its crash.
func (e Executor) awaitDatabase(ctx context.Context, spec run.Spec) error {
	rounds := 1
	probe := readinessProbe(spec.Action, spec.Engine, spec.Database.Username, spec.Database.Name)
	if spec.Dump != nil && spec.Dump.PutsBack() {
		rounds = restartRounds
		if spec.Engine == run.EngineMongoDB {
			probe = probeMongoDBSize(spec.Database)
		}
	}
	for {
		err := waitForDatabase(
			ctx, spec.Database.Host, spec.Database.Port, probe,
			e.DatabaseReadinessTimeout, e.DatabaseReadinessRetry,
		)
		if err == nil {
			return nil
		}
		if spec.Dump != nil && ctx.Err() == nil {
			if room, roomErr := roomOf(spec.Volume.Path); roomErr == nil && room.free < room.floor() {
				return &ExecutionError{Code: ErrorVolumeTooSmall, ShortBytes: 2 * room.floor(), cause: err}
			}
		}
		if rounds--; rounds == 0 || ctx.Err() != nil {
			return &ExecutionError{Code: ErrorDatabaseCommand, cause: err}
		}
	}
}
