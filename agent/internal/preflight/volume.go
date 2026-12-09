package preflight

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/volumes"
)

const gib = volumes.GiB

// checkLoopFile allows loop mode only on an ext4 or XFS root, where direct I/O and fallocate behave as the volume
// filesystem needs, and only with 20 GiB left for the loop file after the reserve. A refusal prints the figures. A
// loop file an earlier install left, uninstalled without --erase-data, is kept with its volumes: its space is taken.
func checkLoopFile(host Host, options Options) (Check, *volumes.LoopPlan) {
	filesystem, err := host.Filesystem(options.DataLocation)
	if err != nil {
		return refused(CheckLoopFile, "unknown", fmt.Sprintf("%s could not be read: %v.", options.DataLocation, err)), nil
	}
	if filesystem.Type != "ext4" && filesystem.Type != "xfs" {
		return refused(CheckLoopFile, "the root filesystem is "+filesystem.Type,
			"loop mode needs ext4 or XFS: name a device for volumes with --volume-device."), nil
	}
	if keptLoopFile(host, options) {
		return passed(CheckLoopFile, "the root filesystem is "+filesystem.Type+", "+
			filepath.Join(options.DataLocation, volumes.LoopFileName)+" of an earlier install is kept with its volumes"), nil
	}
	plan := volumes.PlanLoop(filesystem.SizeBytes, filesystem.FreeBytes, options.Builds)
	role := ""
	if options.Builds {
		role = " with the Builds role"
	}
	value := fmt.Sprintf("root %s, %s free, reserve %s%s, loop file %s", gibs(plan.RootBytes), gibs(plan.FreeBytes),
		gibs(plan.ReserveBytes), role, gibs(plan.LoopBytes))
	if shortfall := plan.Shortfall(); shortfall > 0 {
		return refused(CheckLoopFile, value, fmt.Sprintf("%s short of the 20 GiB loop mode needs: free space on the "+
			"root or name a device for volumes with --volume-device.", gibs(shortfall))), &plan
	}
	return passed(CheckLoopFile, value), &plan
}

// keptLoopFile is whether an earlier install, uninstalled without --erase-data, left its loop file, which install
// keeps with its volumes in loop mode.
func keptLoopFile(host Host, options Options) bool {
	return options.VolumeDevice == "" && host.Exists(filepath.Join(options.DataLocation, volumes.LoopFileName))
}

// checkVolumeDevice allows a /dev/disk/by-id/ device of 20 GiB or more that holds no partition table or filesystem,
// or one that does when --wipe-volume-device says it may be erased, or the volume filesystem an earlier install made
// on it, which install keeps. Nothing is detected or formatted on its own.
func checkVolumeDevice(ctx context.Context, host Host, options Options) Check {
	device := options.VolumeDevice
	if err := volumes.CheckDevicePath(device); err != nil {
		return refused(CheckVolumeDevice, device, err.Error()+".")
	}
	if !host.Exists(device) {
		return refused(CheckVolumeDevice, device+" does not exist", "name a device this Server has.")
	}
	output, err := host.Run(ctx, "blockdev", "--getsize64", device)
	size, parseErr := strconv.ParseInt(strings.TrimSpace(string(output)), 10, 64)
	if err != nil || parseErr != nil {
		return refused(CheckVolumeDevice, device, fmt.Sprintf("its size could not be read: %v.", firstError(err, parseErr)))
	}
	if size < volumes.MinBytes {
		return refused(CheckVolumeDevice, fmt.Sprintf("%s is %s", device, gibs(size)), "at least 20 GiB is needed.")
	}
	if check, inUse := deviceInUse(ctx, host, device); inUse {
		return check
	}
	output, err = host.Run(ctx, "wipefs", "--no-act", "--json", "--output", "TYPE,LABEL", device)
	signatures, parseErr := volumes.ParseSignatures(output)
	if err != nil || parseErr != nil {
		return refused(CheckVolumeDevice, device, fmt.Sprintf("its signatures could not be read: %v.",
			firstError(err, parseErr)))
	}
	value := fmt.Sprintf("%s, %s", device, gibs(size))
	switch {
	case len(signatures) == 0:
		return passed(CheckVolumeDevice, value+", empty")
	case volumes.IsVolumeFilesystem(signatures):
		return passed(CheckVolumeDevice, value+", holds the volume filesystem of an earlier install, which is kept")
	}
	holds := volumes.ListSignatures(signatures)
	if !options.WipeVolumeDevice {
		return refused(CheckVolumeDevice, value+", holds "+holds,
			"erase it with --wipe-volume-device, or name an empty device.")
	}
	return passed(CheckVolumeDevice, value+", holds "+holds+", to be erased")
}

// deviceInUse refuses the device when it, or a partition or holder of it, is mounted, or when the root filesystem
// sits on it: nothing in use is ever formatted, whatever --wipe-volume-device says. Devices are matched by their
// numbers, so a /dev/disk/by-id/ link, a device node passed into a container and lsblk's names all agree.
func deviceInUse(ctx context.Context, host Host, device string) (Check, bool) {
	number, err := host.DeviceNumber(device)
	if err != nil {
		return refused(CheckVolumeDevice, device, fmt.Sprintf("it is not a block device: %v.", err)), true
	}
	tree, err := blockDevices(ctx, host, "--output", "NAME,MAJ:MIN,MOUNTPOINTS")
	if err != nil {
		return refused(CheckVolumeDevice, device, fmt.Sprintf("the block devices could not be read: %v.", err)), true
	}
	nodes := withNumber(tree, number)
	if len(nodes) == 0 {
		// lsblk lists no device-mapper device inside a container, where a device may be passed in as one.
		nodes = []blockDevice{{Name: device, Number: number}}
	}
	value := fmt.Sprintf("%s (%s)", device, nodes[0].Name)
	root, err := host.Run(ctx, "findmnt", "--noheadings", "--output", "MAJ:MIN", "/")
	if err != nil {
		return refused(CheckVolumeDevice, value, fmt.Sprintf("the root filesystem's device could not be read: %v.", err)), true
	}
	if len(withNumber(nodes, strings.TrimSpace(string(root)))) > 0 {
		return refused(CheckVolumeDevice, value+", it holds the root filesystem",
			"the system disk is never used for volumes: name another device."), true
	}
	if name, mountpoint, ok := mounted(nodes); ok {
		return refused(CheckVolumeDevice, fmt.Sprintf("%s, %s is mounted on %s", value, name, mountpoint),
			"a device in use is never erased: unmount it, or name another."), true
	}
	if name, mountpoint, ok := mountedHere(host, nodes); ok {
		return refused(CheckVolumeDevice, fmt.Sprintf("%s, %s is mounted on %s", value, name, mountpoint),
			"a device in use is never erased: unmount it, or name another."), true
	}
	return Check{}, false
}

// blockDevice is one device of `lsblk --json`, with its children: partitions and holders, or with --inverse the
// devices it sits on.
type blockDevice struct {
	Name        string        `json:"name"`
	Number      string        `json:"maj:min"`
	Mountpoints []*string     `json:"mountpoints"`
	Children    []blockDevice `json:"children"`
}

func blockDevices(ctx context.Context, host Host, args ...string) ([]blockDevice, error) {
	output, err := host.Run(ctx, "lsblk", append([]string{"--json", "--paths"}, args...)...)
	if err != nil {
		return nil, err
	}
	var tree struct {
		Blockdevices []blockDevice `json:"blockdevices"`
	}
	if err := json.Unmarshal(output, &tree); err != nil {
		return nil, fmt.Errorf("lsblk: %w", err)
	}
	return tree.Blockdevices, nil
}

func mounted(devices []blockDevice) (name, mountpoint string, ok bool) {
	for _, device := range devices {
		for _, point := range device.Mountpoints {
			if point != nil && *point != "" {
				return device.Name, *point, true
			}
		}
		if name, mountpoint, ok := mounted(device.Children); ok {
			return name, mountpoint, true
		}
	}
	return "", "", false
}

// mountedHere finds a mount of one of the devices in this mount namespace by its number, which lsblk may not show.
func mountedHere(host Host, devices []blockDevice) (name, mountpoint string, ok bool) {
	data, err := host.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return "", "", false
	}
	numbered := map[string]string{}
	var walk func([]blockDevice)
	walk = func(devices []blockDevice) {
		for _, device := range devices {
			numbered[device.Number] = device.Name
			walk(device.Children)
		}
	}
	walk(devices)
	for line := range strings.SplitSeq(string(data), "\n") {
		if fields := strings.Fields(line); len(fields) > 4 {
			if name, ok := numbered[fields[2]]; ok {
				return name, fields[4], true
			}
		}
	}
	return "", "", false
}

// withNumber is every device numbered number in the trees, with its partitions and holders.
func withNumber(devices []blockDevice, number string) []blockDevice {
	out := []blockDevice{}
	for _, device := range devices {
		if device.Number == number {
			out = append(out, device)
		}
		out = append(out, withNumber(device.Children, number)...)
	}
	return out
}

func firstError(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func gibs(bytes int64) string { return volumes.Gibs(bytes) }
