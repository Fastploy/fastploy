//go:build !linux

package runtime

import "time"

var processStart = time.Now()

// BootClock is the time since the process started on a system without CLOCK_BOOTTIME, where no Server runs.
func BootClock() time.Duration { return time.Since(processStart) }

// BootID names this process's run: the times kept on disk count only within it.
func BootID() string { return processStart.String() }
