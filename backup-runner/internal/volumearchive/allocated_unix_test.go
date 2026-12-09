// SPDX-License-Identifier: Apache-2.0

//go:build unix

package volumearchive

import (
	"syscall"
	"testing"
)

// allocatedBytes is what a file takes on its filesystem, holes excluded.
func allocatedBytes(t *testing.T, path string) int64 {
	t.Helper()
	var stat syscall.Stat_t
	must(t, syscall.Stat(path, &stat))
	return stat.Blocks * 512
}
