package runtime

import "golang.org/x/sys/unix"

func isTmpfs(stat unix.Statfs_t) bool { return stat.Type == unix.TMPFS_MAGIC }
