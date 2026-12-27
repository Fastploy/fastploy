package runtime

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// clockTick is the unit of the times in /proc, USER_HZ, which is 100 on every architecture Go runs on.
const clockTick = time.Second / 100

// startTimeField is starttime in /proc/<pid>/stat, counted from the state, the first field after the name.
const startTimeField = 19

// processAge is how long the process whose /proc/<pid>/stat this is runs, at sinceBoot on CLOCK_BOOTTIME.
func processAge(stat string, sinceBoot time.Duration) (time.Duration, error) {
	// The name, in parentheses, may hold spaces and parentheses of its own.
	fields := strings.Fields(stat[strings.LastIndex(stat, ")")+1:])
	if len(fields) <= startTimeField {
		return 0, fmt.Errorf("%d fields after the name", len(fields))
	}
	ticks, err := strconv.ParseInt(fields[startTimeField], 10, 64)
	if err != nil {
		return 0, err
	}
	return max(0, sinceBoot-time.Duration(ticks)*clockTick), nil
}

// startOf is when a process started, zero when that is unknown.
func startOf(pid int) time.Time {
	stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return time.Time{}
	}
	age, err := processAge(string(stat), BootClock())
	if err != nil {
		return time.Time{}
	}
	return time.Now().Add(-age)
}
