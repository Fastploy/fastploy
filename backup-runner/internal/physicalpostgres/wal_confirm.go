// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/fastploy/fastploy/backup-runner/internal/blob"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

const (
	// walConfirmationName is the object of a generation's archive that says until when the archive holds everything the
	// database wrote. An idle database adds no WAL, so its newest record says nothing about the hours since.
	walConfirmationName    = "confirmed.json"
	walConfirmationVersion = 2
	// walConfirmInterval is how often the stream asks the database where its WAL ends, and so how often an idle
	// database's stream stores an object, always the same one. Automatic relocation wants a confirmation less than 5
	// minutes older than the loss (src/server/backups/wal-archive.utils.ts, CAUGHT_UP_MS).
	walConfirmInterval = time.Minute
	walPositionTimeout = 10 * time.Second
	// walConfirmTimeout bounds an upload of the confirmation with its retries. A later one is given up, and the next
	// says anew how old its position is.
	walConfirmTimeout = 20 * time.Second
	walPageBytes      = 8192
)

// walPosition is a place in a database's WAL.
type walPosition struct {
	timeline uint32
	lsn      uint64
}

// walConfirmation says that at ConfirmedAt the database's WAL ended at LSN, which its archive reached since: no commit
// made until then is missing from it. ConfirmedAt is the Server's clock, as its commits' times and a restore's target
// are. StoredWithinMS is the most time between then and the storage receiving it, so that a reader who can't trust that
// clock counts back from the storage's own time of the object.
type walConfirmation struct {
	Version        int       `json:"version"`
	OrganizationID string    `json:"organizationId"`
	PolicyID       string    `json:"policyId"`
	Generation     int       `json:"generation"`
	TimelineID     uint32    `json:"timelineId"`
	LSN            string    `json:"lsn"`
	ConfirmedAt    time.Time `json:"confirmedAt"`
	StoredWithinMS int64     `json:"storedWithinMs"`
	HMACSHA256     string    `json:"hmacSha256"`
}

func signWALConfirmation(confirmation walConfirmation, recoveryKey string) ([]byte, error) {
	confirmation.HMACSHA256 = ""
	unsigned, err := json.Marshal(confirmation)
	if err != nil {
		return nil, err
	}
	mac := hmac.New(sha256.New, []byte(recoveryKey))
	_, _ = mac.Write(unsigned)
	confirmation.HMACSHA256 = hex.EncodeToString(mac.Sum(nil))
	return json.Marshal(confirmation)
}

func verifyWALConfirmation(body []byte, recoveryKey string) (walConfirmation, error) {
	var confirmation walConfirmation
	if err := json.Unmarshal(body, &confirmation); err != nil || confirmation.Version != walConfirmationVersion {
		return walConfirmation{}, errors.New("unsupported WAL confirmation")
	}
	signed, err := signWALConfirmation(confirmation, recoveryKey)
	if err != nil || !hmac.Equal(signed, body) {
		return walConfirmation{}, errors.New("WAL confirmation authentication failed")
	}
	return confirmation, nil
}

// walConfirmer confirms the archive of the stream's generation. It asks the database where its WAL ends, and once the
// archive holds that, stores until when it holds everything.
type walConfirmer struct {
	spec run.Spec
	now  func() time.Time
	// position answers where the database's WAL ends now.
	position func(ctx context.Context) (walPosition, error)
	started  time.Time
	asked    time.Time
	// ends are the WAL ends asked for that the archive has not reached, oldest first.
	ends []walEnd
	// archived is how far the archive holds the WAL, as far as this stream uploaded it.
	archived walPosition
}

type walEnd struct {
	walPosition
	at time.Time
}

func newWALConfirmer(spec run.Spec, now func() time.Time) *walConfirmer {
	return &walConfirmer{spec: spec, now: now, started: now(),
		position: func(context.Context) (walPosition, error) { return walPosition{}, errors.New("no database") }}
}

// ask notes where the database's WAL ends, every walConfirmInterval. A database whose WAL ends before what it already
// sent is another one: its data was replaced, and the next generation's stream confirms that.
func (c *walConfirmer) ask(ctx context.Context) {
	at := c.now()
	if !c.asked.IsZero() && at.Sub(c.asked) < walConfirmInterval {
		return
	}
	c.asked = at
	ctx, cancel := context.WithTimeout(ctx, walPositionTimeout)
	defer cancel()
	position, err := c.position(ctx)
	if err != nil {
		return
	}
	if position.timeline == c.archived.timeline && position.lsn+walPageBytes < c.archived.lsn {
		c.ends = nil
		return
	}
	c.ends = append(c.ends, walEnd{walPosition: position, at: at})
}

// behind is whether the database wrote WAL the archive does not hold yet.
func (c *walConfirmer) behind() bool { return len(c.ends) > 0 }

// record notes a file the archive holds.
func (c *walConfirmer) record(file walMetadata) {
	end := file.EndLSN
	if file.Partial {
		end = file.ReachedLSN
	}
	if lsn, err := parseLSN(end); err == nil && (file.TimelineID > c.archived.timeline || lsn > c.archived.lsn) {
		c.archived = walPosition{timeline: file.TimelineID, lsn: lsn}
	}
}

// confirm stores the newest end the archive reached. With nothing spooled, a database that stays at the start of a
// segment has sent all its WAL before: no file says so, and the archive's reader checks that it holds the segment
// before (usableWAL.holds).
func (c *walConfirmer) confirm(ctx context.Context, store *blob.Store, spooled bool) error {
	settled := !spooled && c.archived.lsn == 0 && c.now().Sub(c.started) >= walConfirmInterval
	for index := len(c.ends) - 1; index >= 0; index-- {
		end := c.ends[index]
		reached := end.timeline == c.archived.timeline && end.lsn <= c.archived.lsn
		if !reached && (!settled || end.lsn%walSegmentBytes != 0) {
			continue
		}
		body, err := signWALConfirmation(walConfirmation{
			Version: walConfirmationVersion, OrganizationID: c.spec.OrganizationID, PolicyID: c.spec.PolicyID,
			Generation: c.spec.WAL.Generation, TimelineID: end.timeline, LSN: formatLSN(end.lsn),
			ConfirmedAt: end.at.UTC(),
			// The time between two readings of this process, whatever its clock says or is set to meanwhile.
			StoredWithinMS: (c.now().Sub(end.at) + walConfirmTimeout).Milliseconds(),
		}, c.spec.RecoveryKey)
		if err != nil {
			return err
		}
		key := fmt.Sprintf("%s/%d/%s", c.spec.WAL.ObjectPrefix, c.spec.WAL.Generation, walConfirmationName)
		ctx, cancel := context.WithTimeout(ctx, walConfirmTimeout)
		defer cancel()
		if err := store.PutSmall(ctx, key, body, "application/json"); err != nil {
			return fmt.Errorf("confirm the WAL archive: %w", err)
		}
		c.ends = c.ends[index+1:]
		return nil
	}
	return nil
}

// walEndOf answers where the database's WAL ends, on the disk of its Server. A draining stream's database is another
// Server's, whose own stream confirms it.
func walEndOf(psqlBinary, pgpassPath string, database run.Database, drainingMarker string) func(context.Context) (walPosition, error) {
	return func(ctx context.Context) (walPosition, error) {
		if _, err := os.Stat(drainingMarker); err == nil {
			return walPosition{}, errors.New("the stream drains")
		}
		output, err := queryPSQL(ctx, psqlBinary, pgpassPath, database,
			"SELECT lsn || ' ' || pg_walfile_name(lsn) FROM pg_current_wal_flush_lsn() AS lsn")
		if err != nil {
			return walPosition{}, err
		}
		text, file, _ := strings.Cut(output, " ")
		lsn, lsnErr := parseLSN(text)
		timeline, _, fileErr := parseWALFileName(file)
		if err := errors.Join(lsnErr, fileErr); err != nil || lsn == 0 {
			return walPosition{}, errors.New("the database's WAL position cannot be read")
		}
		return walPosition{timeline: timeline, lsn: lsn}, nil
	}
}

// confirmation is until when the archive held everything its database had written, as its stream last confirmed it, and
// false without one that is the stream's own.
func (a *walArchive) confirmation(ctx context.Context) (walEnd, bool, error) {
	prefix := a.spec.PhysicalRestore.WALObjectPrefix
	body, err := a.store.ReadSmall(ctx, prefix+"/"+walConfirmationName)
	if errors.Is(err, blob.ErrObjectNotFound) {
		return walEnd{}, false, nil
	}
	if err != nil {
		return walEnd{}, false, fmt.Errorf("read the WAL confirmation: %w", err)
	}
	confirmed, err := verifyWALConfirmation(body, a.spec.RecoveryKey)
	generation, _ := strconv.Atoi(filepath.Base(prefix))
	lsn, lsnErr := parseLSN(confirmed.LSN)
	if err != nil || lsnErr != nil || lsn == 0 || confirmed.OrganizationID != a.spec.OrganizationID ||
		confirmed.PolicyID != a.spec.PolicyID || confirmed.Generation != generation {
		fmt.Fprintln(os.Stderr, "the archive's confirmation cannot be used: it is not its stream's own")
		return walEnd{}, false, nil
	}
	return walEnd{walPosition: walPosition{timeline: confirmed.TimelineID, lsn: lsn}, at: confirmed.ConfirmedAt}, true, nil
}

// holds is whether a restore from the Backup replays the database's WAL up to the position.
func (w usableWAL) holds(tip run.PhysicalRestoreArtifact, position walPosition) bool {
	timeline, backups, err := backupsLastSegment(tip)
	if err != nil || position.lsn == 0 {
		return false
	}
	number := (position.lsn - 1) / walSegmentBytes
	if number <= backups {
		return position.timeline <= timeline
	}
	name := walFileName(position.timeline, number)
	for _, segment := range w.segments {
		if segmentName(segment) != name {
			continue
		}
		reached, err := parseLSN(segment.ReachedLSN)
		return !segment.Partial || (err == nil && reached >= position.lsn)
	}
	return false
}
