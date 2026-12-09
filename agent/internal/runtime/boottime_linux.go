package runtime

import (
	"os"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// BootClock is CLOCK_BOOTTIME: the time since boot, counting a suspend, which CLOCK_MONOTONIC (Go's own) does not.
// A guest stopped by its hypervisor sees neither clock move ("the hypervisor-stop exception").
func BootClock() time.Duration {
	var now unix.Timespec
	if err := unix.ClockGettime(unix.CLOCK_BOOTTIME, &now); err != nil {
		panic("CLOCK_BOOTTIME: " + err.Error())
	}
	return time.Duration(now.Nano())
}

// BootID names the current boot, so times on CLOCK_BOOTTIME kept on disk are read only within it.
func BootID() string {
	data, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}
