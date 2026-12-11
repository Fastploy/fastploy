// SPDX-License-Identifier: Apache-2.0

package physicalpostgres

import (
	"bytes"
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

// walEndsAt is where pg_waldump stopped in a segment in progress: at the first record not written yet, or at the first
// page without one. Every byte before it is in the file.
var walEndsAt = regexp.MustCompile(`(?:invalid record length at|in WAL segment [0-9A-F]{24}, LSN) ([0-9A-F]+/[0-9A-F]+)`)

// walContent is what a WAL file holds: when its last transaction ended, zero when none did, and for a segment in
// progress how far its WAL goes, zero when that is not known.
type walContent struct {
	lastCommit time.Time
	reached    uint64
}

// contentOf reads a WAL file of a spool folder with pg_waldump, which opens a segment only by its own name, so one in
// progress gets that name in workDir.
func contentOf(waldump, workDir string) func(ctx context.Context, queue, fileName string) walContent {
	return func(ctx context.Context, queue, fileName string) walContent {
		segment, partial := strings.CutSuffix(fileName, ".partial")
		timeline, number, err := parseWALFileName(segment)
		if err != nil {
			return walContent{}
		}
		begin, end := number*walSegmentBytes, (number+1)*walSegmentBytes
		starts := []uint64{end - walTailBytes, begin}
		if partial {
			starts = starts[1:]
			named, err := os.MkdirTemp(workDir, "segment-")
			if err != nil || os.Symlink(filepath.Join(queue, fileName), filepath.Join(named, segment)) != nil {
				return walContent{}
			}
			defer os.RemoveAll(named)
			queue = named
		}
		content := walContent{}
		for _, start := range starts {
			output, stopped := dumpTransactions(ctx, waldump, queue, timeline, start, end)
			content.lastCommit = lastTransactionEnd(output)
			if found := walEndsAt.FindSubmatch(stopped); partial && found != nil {
				content.reached, _ = parseLSN(string(found[1]))
			}
			if !content.lastCommit.IsZero() {
				break
			}
		}
		return content
	}
}

// dumpTransactions answers the transactions pg_waldump printed and why it stopped. How it exits says nothing: it fails
// at a record that continues in the next segment, after it printed every one before it.
func dumpTransactions(ctx context.Context, waldump, queue string, timeline uint32, start, end uint64) ([]byte, []byte) {
	command := exec.CommandContext(ctx, waldump, "--path="+queue, "--timeline="+strconv.FormatUint(uint64(timeline), 10),
		"--start="+formatLSN(start), "--end="+formatLSN(end), "--rmgr=Transaction")
	command.Env = []string{"LC_ALL=C", "LANG=C", "TZ=UTC"}
	var output, stopped bytes.Buffer
	command.Stdout, command.Stderr = &output, &stopped
	_ = command.Run()
	return output.Bytes(), stopped.Bytes()
}

func lastTransactionEnd(output []byte) time.Time {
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
