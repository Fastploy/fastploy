// SPDX-License-Identifier: Apache-2.0

//go:build unix

package volumearchive

import (
	"io/fs"
	"syscall"
)

// inode is a file's identity on its filesystem: two names with one inode are hard links.
type inode struct{ device, number uint64 }

// hardLink answers the first name of a file with several, and whether this is a later one; a first name is recorded.
func (w *treeWriter) hardLink(info fs.FileInfo, name string) (string, bool) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Nlink < 2 {
		return "", false
	}
	key := inode{device: uint64(stat.Dev), number: stat.Ino}
	if first, seen := w.inodes[key]; seen {
		return first, true
	}
	w.inodes[key] = name
	return "", false
}
