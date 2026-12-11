// SPDX-License-Identifier: Apache-2.0

package engine

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"strings"

	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

const gibibyte = 1 << 30

// Size is what a running database holds.
type Size struct {
	// DataBytes is what its data and indexes take, so what emptying it gives back.
	DataBytes int64
	// Log is PostgreSQL's max_wal_size in bytes, 1 for a MySQL or MariaDB that keeps a binary log, and the free room
	// in bytes MongoDB asks for before it builds an index.
	Log int64
}

// CollectSize runs the plan's size command. MongoDB has none: the runner asks it itself (application.mongoDBSize).
func CollectSize(ctx context.Context, command pipeline.Command) (Size, error) {
	process := exec.CommandContext(ctx, command.Binary, command.Args...)
	process.Env = append(os.Environ(), command.Env...)
	process.Dir = command.Dir
	output, err := process.Output()
	if err != nil {
		return Size{}, errors.New("database size query failed")
	}
	fields := strings.Fields(string(output))
	if len(fields) != 2 {
		return Size{}, errors.New("database size answer is invalid")
	}
	data, dataErr := strconv.ParseInt(fields[0], 10, 64)
	log, logErr := strconv.ParseInt(fields[1], 10, 64)
	if dataErr != nil || logErr != nil || data < 0 || log < 0 {
		return Size{}, errors.New("database size answer is invalid")
	}
	return Size{DataBytes: data, Log: log}, nil
}

// Dump is a Backup a restore loads: the bytes its tool reads, and what the database took when it was taken, 0 when
// that was not recorded.
type Dump struct {
	DataBytes int64
	DumpBytes int64
}

// LoadRoom is the room an empty database needs to load the last of the dumps, when the ones before it were loaded and
// dropped again: the data, and what the engine writes beside it.
//
// PostgreSQL sorts an index beside the finished tables, and its WAL holds about as much as the data until a checkpoint
// frees it, at most about twice max_wal_size. InnoDB's pages are filled less by a load's inserts than its statistics
// say, and a binary log keeps every row of every dump. MongoDB's journal holds what was written since the last
// checkpoint, and it builds no index without some room left free. ClickHouse keeps the parts it merged for eight
// minutes.
func LoadRoom(engine run.Engine, log int64, dumps ...Dump) int64 {
	var total, last Dump
	for _, dump := range dumps {
		last = Dump{DataBytes: loadedBytes(engine, dump), DumpBytes: dump.DumpBytes}
		total.DataBytes += last.DataBytes
		total.DumpBytes += last.DumpBytes
	}
	switch engine {
	case run.EnginePostgreSQL:
		return last.DataBytes*5/4 + min(total.DataBytes*6/5, 2*log)
	case run.EngineMySQL, run.EngineMariaDB:
		return last.DataBytes*13/10 + min(log, 1)*total.DumpBytes*11/10
	case run.EngineMongoDB:
		return last.DataBytes*11/10 + min(total.DataBytes*3/2, 3*gibibyte) + log
	default:
		return last.DataBytes*11/10 + min(last.DataBytes, 64*gibibyte)
	}
}

// loadedBytes is what a dump's data takes once loaded. PostgreSQL's and MongoDB's dumps are compressed.
func loadedBytes(engine run.Engine, dump Dump) int64 {
	if dump.DataBytes > 0 {
		return max(dump.DataBytes, dump.DumpBytes)
	}
	if engine == run.EnginePostgreSQL || engine == run.EngineMongoDB {
		return dump.DumpBytes * 4
	}
	return dump.DumpBytes * 3 / 2
}
