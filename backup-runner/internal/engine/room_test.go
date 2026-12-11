// SPDX-License-Identifier: Apache-2.0

package engine

import (
	"context"
	"testing"

	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
	"github.com/fastploy/fastploy/backup-runner/internal/run"
)

const gigabyte = 1_000_000_000

func TestLoadRoomCountsWhatTheEngineWritesBesideTheData(t *testing.T) {
	backup := Dump{DataBytes: 10 * gigabyte, DumpBytes: 2 * gigabyte}
	saved := Dump{DataBytes: gigabyte, DumpBytes: gigabyte}
	for name, test := range map[string]struct {
		engine run.Engine
		log    int64
		dumps  []Dump
		want   int64
	}{
		"PostgreSQL's WAL up to twice max_wal_size": {run.EnginePostgreSQL, gigabyte, []Dump{backup}, 14.5 * gigabyte},
		"PostgreSQL's WAL of a small database":      {run.EnginePostgreSQL, gigabyte, []Dump{saved}, 2.45 * gigabyte},
		"MySQL without a binary log":                {run.EngineMySQL, 0, []Dump{backup}, 13 * gigabyte},
		"MySQL's binary log":                        {run.EngineMySQL, 1, []Dump{backup}, 15.2 * gigabyte},
		"a binary log that keeps the Backup too":    {run.EngineMySQL, 1, []Dump{backup, saved}, 4.6 * gigabyte},
		"MariaDB as MySQL":                          {run.EngineMariaDB, 1, []Dump{backup}, 15.2 * gigabyte},
		"MongoDB's journal and its index room":      {run.EngineMongoDB, gigabyte, []Dump{saved}, 3.6 * gigabyte},
		"MongoDB's journal up to 3 GiB":             {run.EngineMongoDB, 0, []Dump{backup}, 11*gigabyte + 3*gibibyte},
		"ClickHouse's merged parts":                 {run.EngineClickHouse, 0, []Dump{backup}, 21 * gigabyte},
		"a compressed dump of unknown data":         {run.EnginePostgreSQL, 0, []Dump{{DumpBytes: gigabyte}}, 5 * gigabyte},
		"a dump of unknown data as SQL":             {run.EngineMySQL, 0, []Dump{{DumpBytes: gigabyte}}, 1.95 * gigabyte},
		"statistics older than the data":            {run.EngineMariaDB, 0, []Dump{{DataBytes: 1, DumpBytes: gigabyte}}, 1.3 * gigabyte},
	} {
		if got := LoadRoom(test.engine, test.log, test.dumps...); got != test.want {
			t.Errorf("%s: %d bytes, want %d", name, got, test.want)
		}
	}
}

func TestCollectSizeReadsTheDataAndTheLog(t *testing.T) {
	answer := func(output string) pipeline.Command {
		return pipeline.Command{Binary: "/bin/sh", Args: []string{"-c", output}}
	}
	size, err := CollectSize(context.Background(), answer(`printf '4096\t1\n'`))
	if err != nil || size != (Size{DataBytes: 4096, Log: 1}) {
		t.Fatalf("size = %+v, %v", size, err)
	}
	for _, output := range []string{"exit 1", "printf 4096", `printf -- '-1\t0'`, `printf 'many\t0'`} {
		if size, err := CollectSize(context.Background(), answer(output)); err == nil {
			t.Errorf("%q was read as %+v", output, size)
		}
	}
}
