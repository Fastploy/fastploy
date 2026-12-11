// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// walTailBytes is how much of a segment's end is read for its last commit first. A segment without one there is read
// whole.
const walTailBytes = 1024 * 1024

// transactionEnd is a commit or an abort as pg_waldump prints it: "desc: COMMIT 2026-07-18 11:59:59.500000 UTC", or
// "desc: COMMIT_PREPARED 812: 2026-…". An abort's time bounds the commits before it as a commit's does.
var transactionEnd = regexp.MustCompile(`desc: (?:COMMIT|ABORT)(?:_PREPARED \d+:)? (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?) UTC`)

// lastCommitIn answers when the last transaction in a WAL file of a spool folder ended, read with pg_waldump, zero when
// none did. pg_waldump opens a segment only by its own name, so one in progress gets that name in workDir.
func lastCommitIn(waldump, workDir string) func(ctx context.Context, queue, fileName string) time.Time {
	return func(ctx context.Context, queue, fileName string) time.Time {
		segment, partial := strings.CutSuffix(fileName, ".partial")
		timeline, number, err := parseWALFileName(segment)
		if err != nil {
			return time.Time{}
		}
		begin, end := number*walSegmentBytes, (number+1)*walSegmentBytes
		starts := []uint64{end - walTailBytes, begin}
		if partial {
			starts = starts[1:]
			named, err := os.MkdirTemp(workDir, "segment-")
			if err != nil || os.Symlink(filepath.Join(queue, fileName), filepath.Join(named, segment)) != nil {
				return time.Time{}
			}
			defer os.RemoveAll(named)
			queue = named
		}
		for _, start := range starts {
			if at := lastTransactionEnd(ctx, waldump, queue, timeline, start, end); !at.IsZero() {
				return at
			}
		}
		return time.Time{}
	}
}

// lastTransactionEnd ignores how pg_waldump exits: it fails at a record that continues in the next segment, after it
// printed every one before it.
func lastTransactionEnd(ctx context.Context, waldump, queue string, timeline uint32, start, end uint64) time.Time {
	command := exec.CommandContext(ctx, waldump, "--path="+queue, "--timeline="+strconv.FormatUint(uint64(timeline), 10),
		"--start="+formatLSN(start), "--end="+formatLSN(end), "--rmgr=Transaction")
	command.Env = []string{"LC_ALL=C", "LANG=C", "TZ=UTC"}
	output, _ := command.Output()
	found := transactionEnd.FindAllSubmatch(output, -1)
	if len(found) == 0 {
		return time.Time{}
	}
	at, err := time.Parse("2006-01-02 15:04:05.999999", string(found[len(found)-1][1]))
	if err != nil {
		return time.Time{}
	}
	return at
}
