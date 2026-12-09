package image

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

// The kernel, not a file of the Agent's, says whether a volume is attached and mounted: its loop device is found by
// the image's device and inode, its mounts by the loop's device number. After a crash or a reboot there is no stale
// state to trust, and a volume an earlier Agent process attached is still recognised.

// loopDevice is one row of `losetup --json --list --output NAME,MAJ:MIN,BACK-INO,BACK-MAJ:MIN`.
type loopDevice struct {
	Name          string `json:"name"`
	Device        string `json:"maj:min"`
	BackingInode  number `json:"back-ino"`
	BackingDevice string `json:"back-maj:min"`
}

// number is a losetup column that util-linux prints as a JSON number or, in older releases, as a string.
type number uint64

func (n *number) UnmarshalJSON(data []byte) error {
	text := string(bytes.Trim(data, `"`))
	if text == "" || text == "null" {
		*n = 0
		return nil
	}
	value, err := strconv.ParseUint(text, 10, 64)
	*n = number(value)
	return err
}

// parseLoops reads losetup's JSON; no loop device at all prints nothing.
func parseLoops(output []byte) ([]loopDevice, error) {
	if len(bytes.TrimSpace(output)) == 0 {
		return nil, nil
	}
	var list struct {
		Loops []loopDevice `json:"loopdevices"`
	}
	if err := json.Unmarshal(output, &list); err != nil {
		return nil, fmt.Errorf("losetup output: %w", err)
	}
	return list.Loops, nil
}

// fileIdentity is a file's device (major:minor) and inode, which is how the kernel names a loop's backing file.
type fileIdentity struct {
	device string
	inode  uint64
}

// loopFor finds the loop device backed by a file; a loop device is global to the kernel, so this sees loops attached
// in any mount namespace or container.
func loopFor(loops []loopDevice, file fileIdentity) (loopDevice, bool) {
	for _, loop := range loops {
		if uint64(loop.BackingInode) == file.inode && loop.BackingDevice == file.device {
			return loop, true
		}
	}
	return loopDevice{}, false
}

// mount is one line of /proc/self/mountinfo, reduced to what the Agent reads.
type mount struct {
	device     string // major:minor of the mounted filesystem
	mountPoint string
}

// parseMountInfo reads /proc/self/mountinfo (proc(5)): the third field is the device, the fifth the mount point,
// with spaces, tabs, newlines and backslashes escaped as octal.
func parseMountInfo(data []byte) ([]mount, error) {
	var mounts []mount
	for line := range strings.Lines(string(data)) {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if len(fields) < 10 {
			return nil, fmt.Errorf("unexpected mountinfo line %q", strings.TrimSpace(line))
		}
		mounts = append(mounts, mount{device: fields[2], mountPoint: unescapeMountInfo(fields[4])})
	}
	return mounts, nil
}

func unescapeMountInfo(field string) string {
	if !strings.Contains(field, `\`) {
		return field
	}
	var out strings.Builder
	for i := 0; i < len(field); i++ {
		if field[i] == '\\' && i+3 < len(field) {
			if value, err := strconv.ParseUint(field[i+1:i+4], 8, 8); err == nil {
				out.WriteByte(byte(value))
				i += 3
				continue
			}
		}
		out.WriteByte(field[i])
	}
	return out.String()
}

// mountsOf lists the mount points of one device: a volume's mount and its bind mounts into containers.
func mountsOf(mounts []mount, device string) []string {
	var points []string
	for _, entry := range mounts {
		if entry.device == device {
			points = append(points, entry.mountPoint)
		}
	}
	return points
}
