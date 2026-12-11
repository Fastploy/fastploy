// SPDX-License-Identifier: Apache-2.0

package diskfull

import (
	"errors"
	"fmt"
	"io"
	"syscall"
	"testing"
)

func TestEachDatabasesWordsForAFullDiskAreKnown(t *testing.T) {
	exit := errors.New("exit status 1")
	for engine, output := range map[string]string{
		"PostgreSQL": `pg_restore: error: could not execute query: ERROR:  could not extend file "base/5/1": No space left on device`,
		"MySQL":      `ERROR 1114 (HY000) at line 41: The table 'orders' is full`,
		"MariaDB":    `ERROR 1021 (HY000) at line 7: Disk full (/tmp/#sql); waiting for someone to free some space`,
		"MongoDB":    `Failed: shop.orders: error: (OutOfDiskSpace) available disk space of 104 bytes is less than required`,
		"ClickHouse": `Code: 243. DB::Exception: Cannot reserve 1.00 MiB, not enough space. (NOT_ENOUGH_SPACE)`,
	} {
		if err := Explain(exit, output); !Is(err) || !errors.Is(err, exit) {
			t.Errorf("%s's full disk read as %v", engine, err)
		}
	}
}

func TestNothingElseIsAFullDisk(t *testing.T) {
	for _, err := range []error{nil, io.ErrUnexpectedEOF, syscall.EPIPE,
		Explain(errors.New("exit status 1"), `ERROR:  relation "full" does not exist`), Explain(nil, "No space left on device")} {
		if Is(err) {
			t.Errorf("%v read as a full disk", err)
		}
	}
	if !Is(fmt.Errorf("write: %w", syscall.ENOSPC)) {
		t.Error("the runner's own full disk was not seen")
	}
}
