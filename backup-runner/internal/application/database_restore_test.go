// SPDX-License-Identifier: Apache-2.0

package application

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob/blobtest"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
	"github.com/fastploy/fastploy/backup-runner/internal/smallfs"
)

// runningDatabase is a PostgreSQL that holds data megabytes on a Volume of 256 MB with free megabytes left, whose
// stand-in for pg_restore runs load. It restores its own Backup as dump says, and answers what its tools ran.
func runningDatabase(t *testing.T, data, free int, load string, dump run.Dump) (string, error) {
	t.Helper()
	return runningDatabaseThat(t, "", data, free, load, dump)
}

// runningDatabaseThat is one whose client runs the shell command first when the restore asks for its size.
func runningDatabaseThat(t *testing.T, first string, data, free int, load string, dump run.Dump) (string, error) {
	t.Helper()
	volume := smallfs.New(t, 256)
	room, err := roomOf(volume)
	if err != nil {
		t.Fatal(err)
	}
	beside := make([]byte, max(room.free-int64(free)*mebibyte, 0))
	if err := os.WriteFile(filepath.Join(volume, "beside"), beside, 0o600); err != nil {
		t.Fatal(err)
	}
	toolRoot, calls := t.TempDir(), filepath.Join(t.TempDir(), "calls")
	binDir := filepath.Join(toolRoot, "postgresql", "postgresql-18", "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(binDir, "pg_dump"), "#!/bin/sh\nprintf dump")
	writeExecutable(t, filepath.Join(binDir, "psql"), fmt.Sprintf("#!/bin/sh\ncase \"$*\" in\n"+
		"*pg_database_size*) printf '%d\\t1048576' ;;\n*'DROP SCHEMA'*) echo emptied >>'%s' ;;\nesac", data*mebibyte, calls))
	writeExecutable(t, filepath.Join(binDir, "pg_restore"), fmt.Sprintf(
		"#!/bin/sh\ncat >/dev/null\necho loaded >>'%s'\nvolume='%s'\n%s", calls, volume, load))
	executor := Executor{
		Backend: blobtest.New(), ToolRoot: toolRoot, TempRoot: t.TempDir(), RoomSettle: 10 * time.Millisecond,
		DatabaseReadinessTimeout: time.Second, DatabaseReadinessRetry: 10 * time.Millisecond,
	}
	spec := testSpec()
	spec.Database.Host, spec.Database.Port = "127.0.0.1", startTestDatabase(t)
	if _, err := executor.Execute(context.Background(), spec); err != nil {
		t.Fatal(err)
	}
	writeExecutable(t, filepath.Join(binDir, "psql"), fmt.Sprintf("#!/bin/sh\ncase \"$*\" in\n"+
		"*pg_database_size*) %s\nprintf '%%d\\t1048576' %d ;;\n*'DROP SCHEMA'*) echo emptied >>'%s' ;;\nesac",
		first, data*mebibyte, calls))
	spec.Action, spec.Volume, spec.Dump = run.ActionRestore, &run.Volume{Path: volume}, &dump
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	_, err = executor.Execute(ctx, spec)
	if ctx.Err() != nil {
		t.Fatal("the restore waited for room that never came")
	}
	ran, _ := os.ReadFile(calls)
	return string(ran), err
}

func TestARestoreEmptiesNoDatabaseItsVolumeCannotFillAgain(t *testing.T) {
	for name, test := range map[string]struct {
		data, free int
		dump       run.Dump
	}{
		"a Backup larger than the room":       {1, 240, run.Dump{DataBytes: 300 * mebibyte, DumpBytes: 1, SavedDumpBytes: 1}},
		"a saved copy larger than the room":   {200, 70, run.Dump{DataBytes: 1, DumpBytes: 1, SavedDumpBytes: 1}},
		"too little to log what it drops":     {200, 30, run.Dump{DataBytes: 1, DumpBytes: 1, SavedDumpBytes: 1}},
		"a saved copy that goes back with it": {1, 240, run.Dump{DataBytes: 300 * mebibyte, DumpBytes: 1}},
	} {
		t.Run(name, func(t *testing.T) {
			ran, err := runningDatabase(t, test.data, test.free, "", test.dump)
			requireCode(t, err, ErrorVolumeTooSmall)
			var failure *ExecutionError
			if errors.As(err, &failure); failure.ShortBytes <= 0 || failure.Emptied || ran != "" {
				t.Fatalf("ran %q, emptied %v, short of %d bytes", ran, failure.Emptied, failure.ShortBytes)
			}
		})
	}
}

func TestARestoreWithRoomEmptiesTheDatabaseAndLoadsTheBackup(t *testing.T) {
	for name, dump := range map[string]run.Dump{
		"a Backup":                           {DataBytes: 60 * mebibyte, DumpBytes: 1, SavedDumpBytes: 1},
		"a saved copy, whatever room it has": {DataBytes: 300 * mebibyte, DumpBytes: 1, AnyRoom: true},
	} {
		t.Run(name, func(t *testing.T) {
			if ran, err := runningDatabase(t, 1, 240, "", dump); err != nil || ran != "emptied\nloaded\n" {
				t.Fatalf("ran %q: %v", ran, err)
			}
		})
	}
}

func TestARestoreThatFillsTheVolumeStopsWithRoomLeftAndSaysTheDatabaseIsEmpty(t *testing.T) {
	ran, err := runningDatabase(t, 1, 240, "head -c 188743680 /dev/zero >\"$volume/wal\"\nexec sleep 600",
		run.Dump{DataBytes: 1, DumpBytes: 1, SavedDumpBytes: 1})
	requireCode(t, err, ErrorDiskFull)
	var failure *ExecutionError
	if errors.As(err, &failure); !failure.Emptied || failure.ShortBytes < 60*mebibyte || ran != "emptied\nloaded\n" {
		t.Fatalf("ran %q, emptied %v, short of %d bytes", ran, failure.Emptied, failure.ShortBytes)
	}
}

// The database takes a session, then goes down on its full Volume before it answers the first command.
func TestASavedCopyGoesBackOnceADatabaseThatCrashedMeanwhileRunsAgain(t *testing.T) {
	for name, test := range map[string]struct {
		dump run.Dump
		want string
	}{
		"a saved copy": {run.Dump{DataBytes: 60 * mebibyte, DumpBytes: 1}, "emptied\nloaded\n"},
		"a Backup":     {run.Dump{DataBytes: 60 * mebibyte, DumpBytes: 1, SavedDumpBytes: 1}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			ran, err := runningDatabaseThat(t, "[ -e \"$0.crashed\" ] || { touch \"$0.crashed\"; exit 2; }", 1, 240, "", test.dump)
			if ran != test.want || (err == nil) != (test.want != "") {
				t.Fatalf("ran %q: %v", ran, err)
			}
			if err != nil {
				requireCode(t, err, ErrorDatabaseCommand)
			}
		})
	}
}

func TestADatabaseThatIsDownOnAFullVolumeNeedsALargerOne(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	executor := Executor{DatabaseReadinessTimeout: 50 * time.Millisecond, DatabaseReadinessRetry: 10 * time.Millisecond}
	spec := testSpec()
	spec.Action, spec.Database.Host, spec.Database.Port = run.ActionRestore, "127.0.0.1", port
	spec.Volume, spec.Dump = &run.Volume{Path: smallfs.New(t, 48)}, &run.Dump{DumpBytes: 1}

	err = executor.awaitDatabase(context.Background(), spec)
	requireCode(t, err, ErrorVolumeTooSmall)
	var failure *ExecutionError
	if errors.As(err, &failure); failure.ShortBytes != 128*mebibyte {
		t.Fatalf("short of %d bytes", failure.ShortBytes)
	}

	spec.Volume, spec.Dump = nil, nil
	requireCode(t, executor.awaitDatabase(context.Background(), spec), ErrorDatabaseCommand)
}
