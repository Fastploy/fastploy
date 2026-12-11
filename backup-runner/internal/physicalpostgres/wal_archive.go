// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/cryptostream"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

// ErrWALHole is WAL that is gone from an archive that goes on after it: the Backups before it restore no later than it.
var ErrWALHole = errors.New("the WAL archive has a hole")

const (
	walSegmentBytes = 16 * 1024 * 1024
	// walCatchUpLimit is how long a segment may stay missing before WAL archived after it. A stream records its
	// segments in order, so only the stream of a database that moved to another Server is ahead of one still to
	// come, and the stream it replaced ends within 10 minutes (postgres-wal-stream.service.ts, WAL_STREAM_HANDOVER_MS).
	walCatchUpLimit = 15 * time.Minute
)

// usableWAL is the WAL a restore from a Backup can replay: every segment after the Backup up to the first one the
// archive does not hold. src/server/backups/wal-archive.utils.ts finds the same end from the archive's listing;
// testdata/wal-archives.json holds the cases both agree on.
type usableWAL struct {
	segments  []walMetadata
	histories []walMetadata
	// missing is the segment the archive lacks though WAL after it exists, nil when the archive ends after segments.
	missing *missingWAL
}

type missingWAL struct {
	name string
	// since is when it was already missing, zero for one whose object is gone or damaged.
	since time.Time
}

// until is the time every commit until which the WAL holds, zero when it is not known.
func (w usableWAL) until() time.Time {
	var until time.Time
	for _, segment := range w.segments {
		until = later(until, segment.DataUntil)
	}
	return until
}

// holed is whether the missing segment will never come.
func (w usableWAL) holed(now time.Time) bool {
	return w.missing != nil && now.Sub(w.missing.since) > walCatchUpLimit
}

// cutBefore ends the WAL before its segment at index, whose object is gone or damaged.
func (w usableWAL) cutBefore(index int) usableWAL {
	return usableWAL{segments: w.segments[:index], histories: w.histories,
		missing: &missingWAL{name: segmentName(w.segments[index])}}
}

// end says where the WAL ends, for the restore's log.
func (w usableWAL) end() string {
	if w.missing == nil {
		return "the newest WAL in the archive"
	}
	return "the end of the archive's usable WAL, before segment " + w.missing.name + ", which the archive does not hold"
}

// selectUsableWAL finds the WAL a restore from the chain's tip can replay among the archive's records, along the
// newest timeline that descends from the tip's. The Backup itself holds the segment it ended in, whole, as ending it
// switches PostgreSQL to the next one. A partial segment stands in for its segment only at the end, as the WAL in it
// may stop anywhere.
func selectUsableWAL(records []walMetadata, tip run.PhysicalRestoreArtifact) (usableWAL, error) {
	timeline, backups, err := backupsLastSegment(tip)
	if err != nil {
		return usableWAL{}, err
	}
	segments, histories, err := groupWALRecords(records)
	if err != nil {
		return usableWAL{}, err
	}
	path := newestTimelinePath(timeline, histories)
	usable := usableWAL{}
	next := backups + 1
	for {
		segment, ok := segments[walFileName(path.at(next), next)]
		if !ok {
			break
		}
		usable.segments = append(usable.segments, segment)
		if segment.Partial {
			break
		}
		next++
	}
	usable.missing = missingAt(segments, path, next)
	usable.histories = path.historiesOf(usable.segments, histories)
	return usable, nil
}

// backupsLastSegment is the Backup's timeline and the number of the segment it ended in.
func backupsLastSegment(tip run.PhysicalRestoreArtifact) (uint32, uint64, error) {
	timeline, err := strconv.ParseUint(tip.TimelineID, 10, 32)
	if err != nil || timeline == 0 {
		return 0, 0, errors.New("invalid recovery timeline")
	}
	end, err := parseLSN(tip.WALEnd)
	if err != nil || end == 0 {
		return 0, 0, errors.New("invalid Backup end")
	}
	return uint32(timeline), (end - 1) / walSegmentBytes, nil
}

// missingAt is the segment missing at next, when the archive holds WAL after it.
func missingAt(segments map[string]walMetadata, path timelinePath, next uint64) *missingWAL {
	var since time.Time
	for name, segment := range segments {
		timeline, number, err := parseWALFileName(name)
		if err == nil && number > next && path.at(number) == timeline && (since.IsZero() || segment.ReceivedAt.Before(since)) {
			since = segment.ReceivedAt
		}
	}
	if since.IsZero() {
		return nil
	}
	return &missingWAL{name: walFileName(path.at(next), next), since: since}
}

// timelinePath is the timelines a replay goes through, each with the segment it begins in. PostgreSQL reads the
// segment two timelines share from the newer one, which starts with a copy of the older one's WAL up to the switch.
type timelinePath []timelineStart

type timelineStart struct {
	timeline uint32
	segment  uint64
}

func (p timelinePath) at(segment uint64) uint32 {
	timeline := p[0].timeline
	for _, start := range p[1:] {
		if start.segment <= segment {
			timeline = start.timeline
		}
	}
	return timeline
}

// historiesOf is the history of each timeline the segments are on. A newer timeline's is left out, so PostgreSQL does
// not follow it.
func (p timelinePath) historiesOf(segments []walMetadata, histories map[uint32]walMetadata) []walMetadata {
	selected := make([]walMetadata, 0)
	for _, start := range p {
		if len(segments) == 0 || start.timeline > segments[len(segments)-1].TimelineID {
			break
		}
		if history, ok := histories[start.timeline]; ok {
			selected = append(selected, history)
		}
	}
	return selected
}

// newestTimelinePath is the path from base to the newest timeline that descends from it.
func newestTimelinePath(base uint32, histories map[uint32]walMetadata) timelinePath {
	newest := timelinePath{{timeline: base}}
	for timeline := range histories {
		path := timelinePath{}
		for timeline != base {
			history, ok := histories[timeline]
			if !ok {
				break
			}
			switched, _ := parseLSN(history.SwitchLSN)
			path = append(path, timelineStart{timeline: timeline, segment: switched / walSegmentBytes})
			timeline = history.ParentTimeline
		}
		if timeline != base || len(path) == 0 || path[0].timeline <= newest[len(newest)-1].timeline {
			continue
		}
		slices.Reverse(path)
		newest = append(timelinePath{{timeline: base}}, path...)
	}
	return newest
}

// groupWALRecords sorts the records into segments by name, a finished segment in place of a partial upload of it, and
// each timeline's history. A finished segment holds at least what its partial upload held.
func groupWALRecords(records []walMetadata) (map[string]walMetadata, map[uint32]walMetadata, error) {
	segments := make(map[string]walMetadata)
	histories := make(map[uint32]walMetadata)
	for _, record := range records {
		if strings.HasSuffix(record.FileName, ".history") {
			if record.ParentTimeline == 0 || record.ParentTimeline >= record.TimelineID {
				return nil, nil, errors.New("WAL archive contains invalid timeline history")
			}
			if _, err := parseLSN(record.SwitchLSN); err != nil {
				return nil, nil, errors.New("WAL archive contains invalid timeline switch coordinates")
			}
			histories[record.TimelineID] = record
			continue
		}
		name := segmentName(record)
		if kept, ok := segments[name]; ok {
			until := later(kept.DataUntil, record.DataUntil)
			if !kept.Partial {
				record = kept
			}
			record.DataUntil = until
		}
		segments[name] = record
	}
	return segments, histories, nil
}

func segmentName(record walMetadata) string { return strings.TrimSuffix(record.FileName, ".partial") }

func walFileName(timeline uint32, segment uint64) string {
	return fmt.Sprintf("%08X%08X%08X", timeline, segment/256, segment%256)
}

func later(one, other time.Time) time.Time {
	if other.After(one) {
		return other
	}
	return one
}

// walArchive reads the archive a restore replays. A stream still writes to it while the restore waits for it, so it
// is listed again each time, and only the records not read yet are read.
type walArchive struct {
	spec  run.Spec
	store *blob.Store
	read  map[string]walMetadata
}

func newWALArchive(spec run.Spec, store *blob.Store) *walArchive {
	return &walArchive{spec: spec, store: store, read: map[string]walMetadata{}}
}

// usable is the WAL the restore can replay from the archive as it stands.
func (a *walArchive) usable(ctx context.Context) (usableWAL, error) {
	tip := a.spec.PhysicalRestore.Artifacts[len(a.spec.PhysicalRestore.Artifacts)-1]
	timeline, backups, err := backupsLastSegment(tip)
	if err != nil {
		return usableWAL{}, err
	}
	records, err := a.records(ctx, walFileName(timeline, backups))
	if err != nil {
		return usableWAL{}, err
	}
	return selectUsableWAL(records, tip)
}

// records reads the generation's records from the segment first on, and its timeline histories.
func (a *walArchive) records(ctx context.Context, first string) ([]walMetadata, error) {
	prefix := a.spec.PhysicalRestore.WALObjectPrefix + "/"
	keys, err := a.store.List(ctx, prefix)
	if err != nil {
		return nil, err
	}
	records := make([]walMetadata, 0)
	for _, key := range keys {
		name, isRecord := strings.CutSuffix(strings.TrimPrefix(key, prefix), walMetadataSuffix)
		if !isRecord || (name < first && !strings.HasSuffix(name, ".history")) {
			continue
		}
		record, found, err := a.record(ctx, key)
		if err != nil {
			return nil, err
		}
		if found {
			records = append(records, record)
		}
	}
	return records, nil
}

// record reads the record at key. One that is gone, damaged or not the policy's own is not found, as if its file were
// missing from the archive.
func (a *walArchive) record(ctx context.Context, key string) (walMetadata, bool, error) {
	if record, ok := a.read[key]; ok {
		return record, true, nil
	}
	body, err := a.store.ReadSmall(ctx, key)
	if err != nil && !errors.Is(err, blob.ErrObjectNotFound) {
		return walMetadata{}, false, fmt.Errorf("read WAL metadata: %w", err)
	}
	var record walMetadata
	if err == nil {
		record, err = a.verified(key, body)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "the archive's record %s cannot be used: %s\n", filepath.Base(key), err)
		return walMetadata{}, false, nil
	}
	// The stream replaces a partial segment's record.
	if !record.Partial {
		a.read[key] = record
	}
	return record, true, nil
}

// verified is the record stored at key, when it is the one the policy's stream signed for it.
func (a *walArchive) verified(key string, body []byte) (walMetadata, error) {
	prefix := a.spec.PhysicalRestore.WALObjectPrefix
	generation, _ := strconv.Atoi(filepath.Base(prefix))
	record, err := verifyWALMetadata(body, a.spec.RecoveryKey)
	if err != nil {
		return walMetadata{}, err
	}
	validName := finalizedWALPattern.MatchString(record.FileName) ||
		(record.Partial && partialWALPattern.MatchString(record.FileName))
	if record.OrganizationID != a.spec.OrganizationID || record.PolicyID != a.spec.PolicyID ||
		record.Generation != generation || record.ObjectKey+walMetadataSuffix != key ||
		record.ObjectKey != prefix+"/"+record.FileName || !validName {
		return walMetadata{}, errors.New("WAL metadata is outside the protected PostgreSQL policy")
	}
	return record, nil
}

// download writes the usable WAL into directory, by the names PostgreSQL asks for, and answers what it wrote: less
// than usable when a segment's object turns out to be gone or damaged.
func (a *walArchive) download(ctx context.Context, usable usableWAL, directory string) (usableWAL, error) {
	fetch := func(record walMetadata) error {
		err := restoreWALObjectRetrying(ctx, a.store, a.spec.RecoveryKey, record, filepath.Join(directory, segmentName(record)))
		if err != nil && !lostForGood(err) {
			// Damage can fail the decryption as a lost connection does; the object's checksum tells them apart.
			err = errors.Join(err, a.checkObject(ctx, record.ObjectKey))
		}
		return err
	}
	// The segment in progress first: its stream replaces it every few seconds, so it is read while the listing
	// still names it.
	if last := len(usable.segments) - 1; last >= 0 && usable.segments[last].Partial {
		if err := fetch(usable.segments[last]); err != nil && !lostForGood(err) {
			return usableWAL{}, err
		} else if err != nil {
			_ = os.Remove(filepath.Join(directory, segmentName(usable.segments[last])))
			usable.segments = usable.segments[:last]
		}
	}
	for _, history := range usable.histories {
		if err := fetch(history); err != nil {
			return usableWAL{}, err
		}
	}
	for index, segment := range usable.segments {
		if segment.Partial {
			continue
		}
		if err := fetch(segment); lostForGood(err) {
			// PostgreSQL stops at the missing file and never asks for the WAL after it.
			_ = os.Remove(filepath.Join(directory, segmentName(segment)))
			fmt.Fprintf(os.Stderr, "the archive's WAL segment %s cannot be used: %s\n", segment.FileName, err)
			return usable.cutBefore(index), nil
		} else if err != nil {
			return usableWAL{}, err
		}
	}
	return usable, nil
}

// checkObject reads a WAL object against its checksum.
func (a *walArchive) checkObject(ctx context.Context, key string) error {
	object, err := a.store.Open(ctx, key)
	if err != nil {
		return err
	}
	defer object.Close()
	_, err = io.Copy(io.Discard, object)
	return err
}

// lostForGood is whether a WAL object is gone or holds something else than the stream stored, which no retry changes.
func lostForGood(err error) bool {
	return errors.Is(err, blob.ErrObjectNotFound) || errors.Is(err, blob.ErrObjectDamaged) ||
		errors.Is(err, cryptostream.ErrAuthentication)
}
