//go:build !linux

package runtime

import "golang.org/x/sys/unix"

func isTmpfs(unix.Statfs_t) bool { return false }
