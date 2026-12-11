// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

const controlReport = `pg_control version number:            1800
Database cluster state:               %s
pg_control last modified:             Wed Dec  9 16:49:59 2026
Latest checkpoint location:           0/4000028
Latest checkpoint's REDO location:    0/4000028
Latest checkpoint's TimeLineID:       1
`

func TestADatabaseThatShutDownCleanlyStoppedAtItsLatestCheckpoint(t *testing.T) {
	t.Parallel()
	stop, err := parseStopPoint(strings.Replace(controlReport, "%s", "shut down", 1))
	if err != nil || stop == nil || stop.text != "0/4000028" || stop.lsn != 0x4000028 || stop.timeline != 1 {
		t.Fatalf("parseStopPoint = %#v, %v", stop, err)
	}
	for _, state := range []string{"in production", "in crash recovery", "shut down in recovery"} {
		if stop, err := parseStopPoint(strings.Replace(controlReport, "%s", state, 1)); err != nil || stop != nil {
			t.Fatalf("a database %s has a stop point: %#v, %v", state, stop, err)
		}
	}
	unreadable := strings.Replace(strings.Replace(controlReport, "%s", "shut down", 1), "0/4000028\n", "none\n", 1)
	if _, err := parseStopPoint(unreadable); err == nil {
		t.Fatal("an unreadable checkpoint location was accepted")
	}
}

func TestTheStopPointIsReadFromTheSavedVolumesControlFile(t *testing.T) {
	t.Parallel()
	bin, data := t.TempDir(), t.TempDir()
	writeExecutable(t, filepath.Join(bin, "pg_controldata"), "#!/bin/sh\necho \"$@\" > \"$(dirname \"$0\")/args\"\ncat <<'EOF'\n"+
		strings.Replace(controlReport, "%s", "shut down", 1)+"EOF\n")

	// A Volume with no database has nothing to stop at.
	if stop, err := readStopPoint(context.Background(), bin, data); err != nil || stop != nil {
		t.Fatalf("a Volume without a database: %#v, %v", stop, err)
	}

	if err := os.MkdirAll(filepath.Join(data, "global"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(data, "global", "pg_control"), []byte("control"), 0o600); err != nil {
		t.Fatal(err)
	}
	stop, err := readStopPoint(context.Background(), bin, data)
	if err != nil || stop == nil || stop.text != "0/4000028" {
		t.Fatalf("readStopPoint = %#v, %v", stop, err)
	}
	if args, _ := os.ReadFile(filepath.Join(bin, "args")); strings.TrimSpace(string(args)) != "-D "+data {
		t.Fatalf("pg_controldata ran with %q", args)
	}
}

// stopWaldump stands in for pg_waldump: it finds the shutdown checkpoint when a segment it is given says "stopped".
const stopWaldump = `#!/bin/sh
for arg; do case "$arg" in --path=*) dir="${arg#--path=}" ;; esac; done
echo "$@" > "$(dirname "$0")/args"
ls "$dir" > "$(dirname "$0")/files"
if grep -q stopped "$dir"/*; then
  echo "rmgr: XLOG len (rec/tot): 114/114, tx: 0, lsn: 0/04000028, prev 0/04000000, desc: CHECKPOINT_SHUTDOWN redo 0/4000028"
  exit 0
fi
echo "pg_waldump: error: could not find a valid record after 0/4000028" >&2
exit 1
`

func TestTheArchiveHoldsTheStopOnceItsSegmentHoldsTheShutdownCheckpoint(t *testing.T) {
	t.Parallel()
	clock := newTestClock("2026-12-09T16:49:43Z")
	stream := newTestStream(t, clock, 1)
	stream.writeCredential(t, "key-1", clock.now().Add(time.Hour))
	bin := t.TempDir()
	writeExecutable(t, filepath.Join(bin, "pg_waldump"), stopWaldump)
	spec := physicalTestSpec()
	spec.PhysicalRestore = &run.PhysicalRestore{WALObjectPrefix: spec.WAL.ObjectPrefix + "/1",
		Artifacts: []run.PhysicalRestoreArtifact{{TimelineID: "1", WALEnd: "0/02000120"}}}
	store, err := blob.NewStore(stream.backend, blob.Options{})
	if err != nil {
		t.Fatal(err)
	}
	stop := &stopPoint{lsn: 0x4000028, text: "0/4000028", timeline: 1}
	holds := func() bool {
		t.Helper()
		held, _, err := archiveHoldsStop(context.Background(), newWALArchive(spec, store), bin, t.TempDir(), stop)
		if err != nil {
			t.Fatal(err)
		}
		return held
	}

	// Nothing of the stop's segment is uploaded yet.
	stream.writeSegment(t, 1, "000000010000000000000003", []byte("earlier"))
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	if holds() {
		t.Fatal("the archive holds a stop whose segment it does not have")
	}

	// The segment in progress, as uploaded while the database still wrote, ends before the stop.
	stream.writeSegment(t, 1, "000000010000000000000004.partial", []byte("running"))
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	if holds() {
		t.Fatal("the archive holds a stop its segment in progress does not reach")
	}

	// The stream's next upload of it, after the database stopped, holds the shutdown checkpoint.
	stream.writeSegment(t, 1, "000000010000000000000004.partial", []byte("running, stopped"))
	clock.advance(walPartialInterval)
	if err := stream.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !holds() {
		t.Fatal("the archive does not hold the stop its segment in progress reaches")
	}
	args, _ := os.ReadFile(filepath.Join(bin, "args"))
	if !strings.Contains(string(args), "--timeline=1 --start=0/4000028 --limit=1") {
		t.Fatalf("pg_waldump ran with %q", args)
	}
	if files, _ := os.ReadFile(filepath.Join(bin, "files")); strings.TrimSpace(string(files)) != "000000010000000000000004" {
		t.Fatalf("pg_waldump read %q, want only the stop's segment, named as PostgreSQL names it", files)
	}
}

func TestTheArchiveDoesNotHoldTheStopWhileASegmentBeforeItIsMissing(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC().Format(time.RFC3339)
	for _, archived := range []struct {
		name     string
		received string
		lost     error
	}{
		{name: "still to come", received: now},
		{name: "lost", received: "2026-07-18T12:00:00Z", lost: ErrWALHole},
	} {
		t.Run(archived.name, func(t *testing.T) {
			t.Parallel()
			clock := newTestClock(archived.received)
			stream := newTestStream(t, clock, 1)
			stream.writeCredential(t, "key-1", clock.now().Add(time.Hour))
			bin := t.TempDir()
			writeExecutable(t, filepath.Join(bin, "pg_waldump"), stopWaldump)
			spec := stream.spec
			spec.PhysicalRestore = &run.PhysicalRestore{WALObjectPrefix: spec.WAL.ObjectPrefix + "/1",
				Artifacts: []run.PhysicalRestoreArtifact{{TimelineID: "1", WALEnd: "0/02000120"}}}
			stop := &stopPoint{lsn: 0x5000028, text: "0/5000028", timeline: 1}
			holds := func() (bool, error) {
				held, _, err := archiveHoldsStop(context.Background(), newWALArchive(spec, stream.store(t)), bin, t.TempDir(), stop)
				return held, err
			}

			stream.writeSegment(t, 1, "000000010000000000000003", []byte("earlier"))
			stream.writeSegment(t, 1, "000000010000000000000005.partial", []byte("running, stopped"))
			if err := stream.uploader.pass(context.Background()); err != nil {
				t.Fatal(err)
			}
			if held, err := holds(); held || !errors.Is(err, archived.lost) {
				t.Fatalf("the archive holds the stop without the segment before it: %v, %v", held, err)
			}

			stream.writeSegment(t, 1, "000000010000000000000004", []byte("between"))
			if err := stream.uploader.pass(context.Background()); err != nil {
				t.Fatal(err)
			}
			if held, err := holds(); !held || err != nil {
				t.Fatalf("the archive does not hold the stop once the segment arrived: %v, %v", held, err)
			}
		})
	}
}

func TestARestoreToTheLatestDataWaitsForTheStopWhileItsWALStillArrives(t *testing.T) {
	t.Parallel()
	stop := &stopPoint{lsn: 0x4000028, text: "0/4000028", timeline: 1}
	asked := 0
	held := func(context.Context) (bool, string, error) { asked++; return asked == 3, "", nil }
	if err := awaitArchivedStop(context.Background(), stop, held, time.Millisecond, time.Minute); err != nil || asked != 3 {
		t.Fatalf("awaitArchivedStop = %v after %d checks, want the third", err, asked)
	}

	// A spool that takes hours on a slow link, a segment every nine minutes.
	synctest.Test(t, func(t *testing.T) {
		began := time.Now()
		spooling := func(context.Context) (bool, string, error) {
			segment := int(time.Since(began) / (9 * time.Minute))
			return segment == 40, strconv.Itoa(segment), nil
		}
		if err := awaitArchivedStop(t.Context(), stop, spooling, stopArchivePoll, stopArchiveStall); err != nil {
			t.Fatalf("awaitArchivedStop = %v while segments still arrived", err)
		}
	})
	synctest.Test(t, func(t *testing.T) {
		began := time.Now()
		never := func(context.Context) (bool, string, error) { return false, "000000010000000000000003", nil }
		err := awaitArchivedStop(t.Context(), stop, never, stopArchivePoll, stopArchiveStall)
		if !errors.Is(err, ErrStopNotArchived) || time.Since(began) != stopArchiveStall {
			t.Fatalf("awaitArchivedStop = %v after %s, want the stop not archived after %s", err, time.Since(began), stopArchiveStall)
		}
	})

	unreadable := errors.New("the archive cannot be listed")
	failing := func(context.Context) (bool, string, error) { return false, "", unreadable }
	if err := awaitArchivedStop(context.Background(), stop, failing, time.Millisecond, time.Minute); !errors.Is(err, unreadable) {
		t.Fatalf("awaitArchivedStop = %v, want the archive's error", err)
	}
}

func TestARestoreToTheLatestDataReplaysUpToWhereTheDatabaseStopped(t *testing.T) {
	t.Parallel()
	stop := &stopPoint{lsn: 0x4000028, text: "0/4000028", timeline: 1}
	for _, lsn := range []string{"0/4000028", "0/04000028", "0/40000A0"} {
		if err := reachedStop(RestoreResult{RecoveredLSN: lsn}, stop, usableWAL{}); err != nil {
			t.Fatalf("a replay to %s: %v", lsn, err)
		}
	}
	for _, lsn := range []string{"0/3FFFFF8", ""} {
		if err := reachedStop(RestoreResult{RecoveredLSN: lsn}, stop, usableWAL{}); err == nil {
			t.Fatalf("a replay to %q was taken for one to the stop", lsn)
		}
	}
	cut := usableWAL{missing: &missingWAL{name: "000000010000000000000004"}}
	if err := reachedStop(RestoreResult{RecoveredLSN: "0/3FFFFF8"}, stop, cut); !errors.Is(err, ErrWALHole) {
		t.Fatalf("a replay that ended at a hole: %v", err)
	}
}
