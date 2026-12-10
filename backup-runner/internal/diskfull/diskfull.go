// SPDX-License-Identifier: Apache-2.0

// Package diskfull tells a disk without room from every other failure, so a full disk is never taken for a Backup whose
// files are missing or damaged.
package diskfull

import (
	"errors"
	"fmt"
	"regexp"
	"syscall"
)

// ErrFull is a tool or database that said its disk was full.
var ErrFull = errors.New("the disk is full")

// said matches what PostgreSQL, MySQL and MariaDB, MongoDB, ClickHouse and the C library say of a full disk.
var said = regexp.MustCompile(`No space left on device|Disk quota exceeded|` +
	`ERROR 1114 \(HY000\).* is full|ERROR 1021 \(HY000\)|OutOfDiskSpace|NOT_ENOUGH_SPACE`)

// Is says whether err is a disk without room: the runner's own write, or a tool's failure marked by Explain.
func Is(err error) bool {
	return errors.Is(err, ErrFull) || errors.Is(err, syscall.ENOSPC) || errors.Is(err, syscall.EDQUOT)
}

// Explain marks err, a tool's failure, as ErrFull when the tool's output says so: an exit code alone never does.
func Explain(err error, output string) error {
	if err == nil || !said.MatchString(output) {
		return err
	}
	return fmt.Errorf("%w: %w", ErrFull, err)
}
