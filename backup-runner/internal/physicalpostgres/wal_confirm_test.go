// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// streamedDatabase is a stream whose database's WAL ends at end, and whose segments in progress hold their WAL up to
// the position in reached.
func streamedDatabase(t *testing.T, end string, reached map[string]string, names ...string) (*testClock, *testStream, *string) {
	t.Helper()
	clock, stream := spooledStream(t, names...)
	stream.uploader.confirmer.position = func(context.Context) (walPosition, error) {
		if end == "" {
			return walPosition{}, errors.New("the database does not answer")
		}
		lsn, err := parseLSN(end)
		return walPosition{timeline: 1, lsn: lsn}, err
	}
	stream.uploader.content = func(_ context.Context, _, fileName string) walContent {
		lsn, _ := parseLSN(reached[fileName])
		return walContent{reached: lsn}
	}
	return clock, stream, &end
}

func (s *testStream) pass(t *testing.T) {
	t.Helper()
	if err := s.uploader.pass(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// confirmed is the stream's confirmation, empty without one.
func (s *testStream) confirmed(t *testing.T) (string, time.Time) {
	t.Helper()
	body, found := s.backend.Object(s.uploader.objectKey(1, walConfirmationName))
	if !found {
		return "", time.Time{}
	}
	confirmation, err := verifyWALConfirmation(body, s.spec.RecoveryKey)
	if err != nil {
		t.Fatal(err)
	}
	return confirmation.LSN, confirmation.ConfirmedAt
}

func (s *testStream) wantConfirmed(t *testing.T, lsn, at string) {
	t.Helper()
	gotLSN, gotAt := s.confirmed(t)
	if gotLSN != lsn || (at != "" && !gotAt.Equal(mustTime(at))) {
		t.Fatalf("the archive is confirmed up to %q at %s, want %q at %s", gotLSN, gotAt, lsn, at)
	}
}

func TestAnIdleDatabasesArchiveIsConfirmedEveryMinuteWithOneObject(t *testing.T) {
	t.Parallel()
	partial := "000000010000000000000004.partial"
	clock, stream, _ := streamedDatabase(t, "0/04000200", map[string]string{partial: "0/04000200"}, partial)
	stream.pass(t)
	stream.wantConfirmed(t, "0/04000200", "2026-07-18T12:00:00Z")
	objects := len(stream.backend.Keys())
	stored := 0
	stream.put = func(string) error { stored++; return nil }
	for range 23 * 60 {
		clock.advance(time.Second)
		stream.pass(t)
	}
	stream.wantConfirmed(t, "0/04000200", "2026-07-18T12:23:00Z")
	if got := len(stream.backend.Keys()); got != objects || stored != 23 {
		t.Fatalf("23 idle minutes stored %d times and left %d objects, want 23 and %d", stored, got, objects)
	}
}

func TestAnArchiveIsNotConfirmedWhileTheDatabaseIsAheadOfIt(t *testing.T) {
	t.Parallel()
	partial := "000000010000000000000004.partial"
	reached := map[string]string{partial: "0/04000200"}
	clock, stream, end := streamedDatabase(t, "0/04000200", reached, partial)
	stream.uploader.interval = 5 * time.Second
	stream.pass(t)

	// The database commits, and nothing of it reaches the spool.
	*end = "0/04000900"
	for range 10 {
		clock.advance(time.Minute)
		stream.pass(t)
	}
	stream.wantConfirmed(t, "0/04000200", "2026-07-18T12:00:00Z")

	// The WAL arrives without changing the file's time: the newest end the archive reached is confirmed.
	reached[partial] = "0/04000900"
	clock.advance(30 * time.Second)
	stream.pass(t)
	stream.wantConfirmed(t, "0/04000900", "2026-07-18T12:10:00Z")
	// It was asked for 30 seconds before it is stored, which must not make it look newer than it is.
	body, _ := stream.backend.Object(stream.uploader.objectKey(1, walConfirmationName))
	if late, _ := verifyWALConfirmation(body, stream.spec.RecoveryKey); late.StoredWithinMS != (30*time.Second + walConfirmTimeout).Milliseconds() {
		t.Fatalf("the confirmation says it was stored within %d ms", late.StoredWithinMS)
	}
	if record := stream.record(t, 1, partial); record.ReachedLSN != "0/04000900" {
		t.Fatalf("the segment in progress is recorded up to %q", record.ReachedLSN)
	}
}

// deadlineBackend keeps the deadline of the last upload.
type deadlineBackend struct {
	blob.Backend
	deadline time.Time
}

func (b *deadlineBackend) PutObject(ctx context.Context, _ string, _ []byte, _ string) error {
	b.deadline, _ = ctx.Deadline()
	return nil
}

func TestAConfirmationIsGivenUpOnceItTookLongerToStoreThanItSays(t *testing.T) {
	t.Parallel()
	confirmer := newWALConfirmer(physicalTestSpec(), time.Now)
	confirmer.archived = walPosition{timeline: 1, lsn: 0x4000200}
	confirmer.ends = []walEnd{{walPosition: confirmer.archived, at: time.Now()}}
	backend := &deadlineBackend{}
	store, err := blob.NewStore(backend, blob.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if err := confirmer.confirm(context.Background(), store, true); err != nil {
		t.Fatal(err)
	}
	if left := time.Until(backend.deadline); left <= 0 || left > walConfirmTimeout {
		t.Fatalf("its upload may take %s, want at most %s", left, walConfirmTimeout)
	}
}

func TestAFinishedSegmentConfirmsWhatTheDatabaseHadWrittenByThen(t *testing.T) {
	t.Parallel()
	_, stream, _ := streamedDatabase(t, "0/05000300", nil, "000000010000000000000003", "000000010000000000000004")
	failing := errors.New("the storage refused the request")
	stream.put = func(key string) error {
		if strings.Contains(key, "000000010000000000000005") {
			return failing
		}
		return nil
	}
	stream.writeSegment(t, 1, "000000010000000000000005", []byte("more"))
	if err := stream.uploader.pass(context.Background()); err == nil {
		t.Fatal("a pass with a failed upload succeeded")
	}
	stream.wantConfirmed(t, "", "")
	stream.put = nil
	stream.pass(t)
	stream.wantConfirmed(t, "0/05000300", "2026-07-18T12:00:00Z")
}

func TestADatabaseThatStaysAtTheStartOfASegmentIsConfirmedByARestartedStream(t *testing.T) {
	t.Parallel()
	clock, stream, end := streamedDatabase(t, "0/05000000", nil)
	if err := os.MkdirAll(filepath.Join(stream.root, "1"), 0o700); err != nil {
		t.Fatal(err)
	}
	stream.pass(t)
	stream.wantConfirmed(t, "", "")
	clock.advance(walConfirmInterval)
	stream.pass(t)
	stream.wantConfirmed(t, "0/05000000", "2026-07-18T12:01:00Z")

	// In the middle of a segment, WAL is still to come.
	*end = "0/05000100"
	clock.advance(walConfirmInterval)
	stream.pass(t)
	stream.wantConfirmed(t, "0/05000000", "2026-07-18T12:01:00Z")
}

func TestAReplacedOrSilentDatabaseConfirmsNothing(t *testing.T) {
	t.Parallel()
	partial := "000000010000000000000004.partial"
	for name, end := range map[string]string{"another database's WAL": "0/02000000", "no answer": ""} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			clock, stream, now := streamedDatabase(t, "0/04000200", map[string]string{partial: "0/04000200"}, partial)
			stream.pass(t)
			*now = end
			clock.advance(2 * walConfirmInterval)
			stream.pass(t)
			stream.wantConfirmed(t, "0/04000200", "2026-07-18T12:00:00Z")
		})
	}
}

func TestAnExpiredCredentialConfirmsNothing(t *testing.T) {
	t.Parallel()
	partial := "000000010000000000000004.partial"
	clock, stream, _ := streamedDatabase(t, "0/04000200", map[string]string{partial: "0/04000200"}, partial)
	stream.pass(t)
	clock.advance(2 * time.Hour)
	if err := stream.uploader.pass(context.Background()); err == nil {
		t.Fatal("the stream uploaded with an expired credential")
	}
	stream.wantConfirmed(t, "0/04000200", "2026-07-18T12:00:00Z")
}

func TestTheSegmentInProgressIsReadUpToWhereItsWALEnds(t *testing.T) {
	t.Parallel()
	for name, test := range map[string]struct {
		message string
		want    uint64
	}{
		"in a page":            {"error in WAL record at 0/04000910: invalid record length at 0/04000AA8: expected at least 24, got 0", 0x4000AA8},
		"at the end of a page": {"error in WAL record at 0/04001FD8: invalid magic number 0000 in WAL segment 000000010000000000000004, LSN 0/04002000, offset 8192", 0x4002000},
		"nowhere it says":      {"could not open file", 0},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			bin := t.TempDir()
			writeExecutable(t, filepath.Join(bin, "pg_waldump"), "#!/bin/sh\necho 'pg_waldump: error: "+test.message+"' >&2\nexit 1\n")
			read := contentOf(filepath.Join(bin, "pg_waldump"), t.TempDir())
			if got := read(context.Background(), t.TempDir(), "000000010000000000000004.partial"); got.reached != test.want {
				t.Fatalf("its WAL ends at %s, want %s", formatLSN(got.reached), formatLSN(test.want))
			}
		})
	}
}

func TestTheDatabaseIsAskedWhereItsWALEndsUnlessTheStreamDrains(t *testing.T) {
	t.Parallel()
	bin := t.TempDir()
	psql := filepath.Join(bin, "psql")
	writeExecutable(t, psql, "#!/bin/sh\necho '0/05000000 000000030000000000000005'\n")
	marker := filepath.Join(bin, "draining")
	ask := walEndOf(psql, "", run.Database{}, marker)
	if got, err := ask(context.Background()); err != nil || got != (walPosition{timeline: 3, lsn: 0x5000000}) {
		t.Fatalf("the database's WAL ends at %#v, %v", got, err)
	}
	if err := os.WriteFile(marker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ask(context.Background()); err == nil {
		t.Fatal("a draining stream asked the database that moved away")
	}
}

func TestARestoreIsCompleteUntilItsArchiveWasConfirmed(t *testing.T) {
	t.Parallel()
	third, partial := "000000010000000000000003", "000000010000000000000004.partial"
	confirm := func(stream *testStream, change func(*walConfirmation)) {
		confirmation := walConfirmation{Version: walConfirmationVersion, OrganizationID: "org-a", PolicyID: "policy-a",
			Generation: 1, TimelineID: 1, LSN: "0/04000000", ConfirmedAt: mustTime("2026-07-18T11:58:00Z")}
		change(&confirmation)
		body, _ := signWALConfirmation(confirmation, stream.spec.RecoveryKey)
		_ = stream.backend.PutObject(context.Background(), stream.uploader.objectKey(1, walConfirmationName), body, "")
	}
	// The last commit in the WAL was made at 11:04, and the stream confirmed the archive at 11:58.
	for name, test := range map[string]struct {
		change           func(*walConfirmation)
		requested        string
		complete, target string
		refused          bool
	}{
		"to the end":                         {complete: "2026-07-18T11:58:00Z"},
		"to a time without commits":          {requested: "2026-07-18T11:30:00Z", complete: "2026-07-18T11:30:00Z", target: "2026-07-18T11:30:00Z"},
		"to a time after the confirmation":   {requested: "2026-07-18T11:58:01Z", refused: true},
		"with a confirmation ahead of it":    {change: func(c *walConfirmation) { c.LSN = "0/04000001" }},
		"with another policy's confirmation": {change: func(c *walConfirmation) { c.PolicyID = "policy-b" }},
		"with another generation's":          {change: func(c *walConfirmation) { c.Generation = 2 }},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			stream, wal := archivedStream(t, third, partial)
			if test.change == nil {
				test.change = func(*walConfirmation) {}
			}
			confirm(stream, test.change)
			wal.spec.PhysicalRestore.RecoveryTargetTime = test.requested
			_, target, complete, err := restoreWAL(context.Background(), wal, t.TempDir(), filepath.Join(t.TempDir(), "wal"))
			if (err != nil) != test.refused {
				t.Fatalf("restoreWAL = %v", err)
			}
			if !complete.Equal(mustTime(test.complete)) {
				t.Fatalf("complete until %s, want %s", complete, test.complete)
			}
			if (target == nil) != (test.target == "") || (target != nil && !target.Equal(mustTime(test.target))) {
				t.Fatalf("recovers to %v, want %q", target, test.target)
			}
		})
	}
}

func TestAChangedConfirmationIsNotUsed(t *testing.T) {
	t.Parallel()
	body, err := signWALConfirmation(walConfirmation{Version: walConfirmationVersion, LSN: "0/04000000", ConfirmedAt: mustTime("2026-07-18T11:58:00Z")}, "recovery-key")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifyWALConfirmation(body, "recovery-key"); err != nil {
		t.Fatal(err)
	}
	changed := strings.Replace(string(body), "11:58", "11:59", 1)
	if _, err := verifyWALConfirmation([]byte(changed), "recovery-key"); err == nil {
		t.Fatal("a changed confirmation was accepted")
	}
}

// The control plane reads the confirmation too (src/server/backups/backup-storage.service.ts); this one is what both
// sides read.
func TestTheConfirmationFixtureIsWhatTheRunnerSigns(t *testing.T) {
	t.Parallel()
	spec := physicalTestSpec()
	body, err := signWALConfirmation(walConfirmation{Version: walConfirmationVersion, OrganizationID: spec.OrganizationID,
		PolicyID: spec.PolicyID, Generation: 1, TimelineID: 1, LSN: "0/04000200",
		ConfirmedAt: mustTime("2026-07-18T12:00:00.25Z"), StoredWithinMS: 20_000}, spec.RecoveryKey)
	if err != nil {
		t.Fatal(err)
	}
	wantFixture(t, "wal-confirmation.golden", body)
}
