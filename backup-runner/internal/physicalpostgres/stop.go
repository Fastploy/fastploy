// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// ErrStopNotArchived is a stopped database whose WAL up to its stop did not reach the archive in time: a restore to
// its latest data would leave commits out, so it restores nothing.
var ErrStopNotArchived = errors.New("the database's WAL up to where it stopped did not reach the archive")

const (
	stopArchivePoll = 2 * time.Second
	// stopArchiveStall is how long a restore waits for another segment of the stopped database's WAL to reach the
	// archive. The WAL stream uploads the last one as soon as the database stops unless it is spooling, and a spool
	// of gigabytes takes hours on a slow link.
	stopArchiveStall = 10 * time.Minute
)

// stopPoint is where a database that shut down cleanly stopped: its shutdown checkpoint, the last WAL record it
// wrote, on its timeline.
type stopPoint struct {
	lsn      uint64
	text     string
	timeline uint32
}

// stoppedAt is where the database stopped, read from its Volume saved once the restore stopped it, as soon as the
// archive holds its WAL up to there. It is nil without a saved Volume, and for a Volume whose database did not shut
// down cleanly, whose WAL after its last checkpoint is unknown: that restore replays to the newest WAL in the archive.
func stoppedAt(ctx context.Context, wal *walArchive, binDir, workDir string) (*stopPoint, error) {
	saved := wal.spec.PhysicalRestore.SavedVolumePath
	if saved == "" {
		return nil, nil
	}
	stop, err := readStopPoint(ctx, binDir, filepath.Join(saved, "data"))
	if err != nil || stop == nil {
		if err == nil {
			fmt.Fprintln(os.Stderr, "the database did not shut down cleanly, so it is restored to the newest WAL in its archive")
		}
		return nil, err
	}
	fmt.Fprintf(os.Stderr, "the database stopped at WAL %s on timeline %d; waiting for its archive to hold it\n",
		stop.text, stop.timeline)
	holds := func(ctx context.Context) (bool, string, error) {
		return archiveHoldsStop(ctx, wal, binDir, workDir, stop)
	}
	if err := awaitArchivedStop(ctx, stop, holds, stopArchivePoll, stopArchiveStall); err != nil {
		return nil, err
	}
	fmt.Fprintf(os.Stderr, "the archive holds the database's WAL up to where it stopped, %s\n", stop.text)
	return stop, nil
}

// readStopPoint reads the stopped database's control file.
func readStopPoint(ctx context.Context, binDir, dataDir string) (*stopPoint, error) {
	if _, err := os.Stat(filepath.Join(dataDir, "global", "pg_control")); errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	command := exec.CommandContext(ctx, filepath.Join(binDir, "pg_controldata"), "-D", dataDir)
	command.Env = []string{"LC_ALL=C", "LANG=C"}
	output, err := command.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("read where the database stopped: %w: %s", err, strings.TrimSpace(string(output)))
	}
	return parseStopPoint(string(output))
}

// parseStopPoint reads pg_controldata's report: only a database shut down cleanly has its last record at its latest
// checkpoint.
func parseStopPoint(report string) (*stopPoint, error) {
	fields := map[string]string{}
	for _, line := range strings.Split(report, "\n") {
		if name, value, found := strings.Cut(line, ":"); found {
			fields[strings.TrimSpace(name)] = strings.TrimSpace(value)
		}
	}
	if fields["Database cluster state"] != "shut down" {
		return nil, nil
	}
	text := fields["Latest checkpoint location"]
	lsn, err := parseLSN(text)
	timeline, timelineErr := strconv.ParseUint(fields["Latest checkpoint's TimeLineID"], 10, 32)
	if err != nil || timelineErr != nil || timeline == 0 {
		return nil, errors.New("the stopped database's control file cannot be read")
	}
	return &stopPoint{lsn: lsn, text: text, timeline: uint32(timeline)}, nil
}

// awaitArchivedStop asks holds every poll until the archive holds the stop, and gives up once the archive's last
// segment, which holds also answers, stayed the same for stall.
func awaitArchivedStop(ctx context.Context, stop *stopPoint, holds func(context.Context) (bool, string, error), poll, stall time.Duration) error {
	last, progressed := "", time.Now()
	for {
		held, newest, err := holds(ctx)
		if err != nil || held {
			return err
		}
		if newest != last {
			last, progressed = newest, time.Now()
		}
		if time.Since(progressed) >= stall {
			return fmt.Errorf("%w, and no more of it came for %s: it stopped at %s", ErrStopNotArchived, stall, stop.text)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(poll):
		}
	}
}

// archiveHoldsStop is whether the archive holds the WAL from the Backup up to the stop's shutdown checkpoint record,
// without a segment missing. It reads the stop's segment, finished or in progress, and the next one, which a record
// that crosses the segment's end continues in, and asks pg_waldump for the record. It also answers the last segment
// without one missing before it.
func archiveHoldsStop(ctx context.Context, wal *walArchive, binDir, workDir string, stop *stopPoint) (bool, string, error) {
	usable, err := wal.usable(ctx)
	if err != nil {
		return false, "", err
	}
	newest := ""
	if count := len(usable.segments); count > 0 {
		newest = segmentName(usable.segments[count-1])
	}
	if usable.holed(time.Now()) {
		return false, newest, fmt.Errorf("%w: segment %s is missing before where the database stopped, %s",
			ErrWALHole, usable.missing.name, stop.text)
	}
	directory, err := os.MkdirTemp(workDir, "stop-")
	if err != nil {
		return false, newest, err
	}
	defer os.RemoveAll(directory)
	fetched := 0
	for _, segment := range usable.segments {
		_, number, err := parseWALFileName(segmentName(segment))
		start := number * walSegmentBytes
		if err != nil || segment.TimelineID != stop.timeline || start+walSegmentBytes <= stop.lsn || start > stop.lsn+walSegmentBytes {
			continue
		}
		output := filepath.Join(directory, segmentName(segment))
		if err := restoreWALObjectRetrying(ctx, wal.store, wal.spec.RecoveryKey, segment, output); err != nil {
			return false, newest, err
		}
		fetched++
	}
	if fetched == 0 {
		return false, newest, nil
	}
	command := exec.CommandContext(ctx, filepath.Join(binDir, "pg_waldump"), "--path="+directory,
		"--timeline="+strconv.FormatUint(uint64(stop.timeline), 10), "--start="+stop.text, "--limit=1")
	command.Env = []string{"LC_ALL=C", "LANG=C"}
	output, err := command.CombinedOutput()
	return err == nil && strings.Contains(string(output), "CHECKPOINT_SHUTDOWN"), newest, nil
}

// reachedStop is an error unless recovery replayed the WAL up to where the database stopped.
func reachedStop(recovered RestoreResult, stop *stopPoint, usable usableWAL) error {
	lsn, err := parseLSN(recovered.RecoveredLSN)
	if err == nil && lsn >= stop.lsn {
		return nil
	}
	if usable.missing != nil {
		return fmt.Errorf("%w: without segment %s, recovery ended at %q, before where the database stopped, %s",
			ErrWALHole, usable.missing.name, recovered.RecoveredLSN, stop.text)
	}
	return fmt.Errorf("recovery ended at %q, before where the database stopped, %s", recovered.RecoveredLSN, stop.text)
}
