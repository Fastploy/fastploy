package volumes

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"path/filepath"
	"strings"
	"time"

	"github.com/fastploy/fastploy/agent/internal/statefile"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

// LoopSectorBytes is the loop device's sector size, which the volume images inside use too.
const LoopSectorBytes = 4096

// LoopFileName is the loop file under the root filesystem's /var/lib.
const LoopFileName = "fastploy/volumes.img"

// Paths are where the volume filesystem and what keeps it live. Tests move them.
type Paths struct {
	// Root is the directory whose filesystem sizes the loop file and the reserve: /var/lib.
	Root     string
	LoopFile string
	Mount    string
	// State is what install step 6 made, which boot, growth and uninstall read.
	State string
	// Choices are the install's choices (package install), which name the device when State is damaged.
	Choices string
	// Units is where systemd reads unit files; Binary is the Agent the units start.
	Units  string
	Binary string
}

// SystemPaths are the running Server's.
func SystemPaths() Paths {
	return Paths{
		Root:     "/var/lib",
		LoopFile: "/var/lib/" + LoopFileName,
		Mount:    "/var/lib/fastploy/volumes",
		State:    "/etc/fastploy/volumes.json",
		Choices:  "/var/lib/fastploy/agent/install.json",
		Units:    "/etc/systemd/system",
		Binary:   "/usr/local/bin/fastploy-agent",
	}
}

// Choice is what the person installing chose: a named device (`--volume-device`), empty for a loop file, whether it
// may be erased (`--wipe-volume-device`), and the Builds role, which keeps a larger reserve on the root.
type Choice struct {
	Device     string `json:"device,omitempty"`
	WipeDevice bool   `json:"-"`
	Builds     bool   `json:"builds"`
}

// Volumes is the volume filesystem on a Server.
type Volumes struct {
	Host  Host
	Paths Paths
	// DeviceWait is how long boot waits for a named device to appear.
	DeviceWait time.Duration
}

// System is the running Server's volume filesystem.
func System() Volumes {
	return Volumes{Host: SystemHost(), Paths: SystemPaths(), DeviceWait: 90 * time.Second}
}

// ErrNotMade: install step 6 has not made the volume filesystem on this Server.
var ErrNotMade = errors.New("this Server has no volume filesystem: install step 6 makes it")

// The phases of the volume filesystem's record (/etc/fastploy/volumes.json).
const (
	// phaseMaking is written before the target is formatted: only while it is set may a make format it.
	phaseMaking = "making"
	// phaseMade: the filesystem is made and in use; nothing formats its target again.
	phaseMade = "made"
	// phaseKept: uninstall without --erase-data kept the filesystem and its data; the next install keeps it, and
	// --erase-data later erases the target it names.
	phaseKept = "kept"
)

// record is what install step 6 made, with the choice it was made with: which boot, growth, uninstall and the
// preflight read.
type record struct {
	Device string `json:"device,omitempty"`
	Builds bool   `json:"builds"`
	Phase  string `json:"phase"`
	// rebuilt is a record whose file is damaged, put together from what else the Server knows.
	rebuilt bool
}

// readRecord is the record on disk, rebuilt when its file is damaged (rebuildRecord), and false without one.
func (v Volumes) readRecord() (record, bool, error) {
	data, err := v.Host.ReadFile(v.Paths.State)
	if errors.Is(err, fs.ErrNotExist) {
		return record{}, false, nil
	}
	if err != nil {
		return record{}, false, err
	}
	rec, err := parseRecord(data)
	if err != nil {
		rec, err = v.rebuildRecord(statefile.Damaged(v.Paths.State, err))
	}
	return rec, err == nil, err
}

// rebuildRecord is the record of a Server whose file is damaged: the device and the role of the install's choices, or
// the loop file that is there. Its phase is made, so nothing formats the target: whatever the volumes are on stays.
func (v Volumes) rebuildRecord(damaged error) (record, error) {
	var choices struct {
		Builds       bool   `json:"builds"`
		VolumeDevice string `json:"volumeDevice"`
	}
	data, err := v.Host.ReadFile(v.Paths.Choices)
	if err == nil {
		err = json.Unmarshal(data, &choices)
	}
	if err == nil && choices.VolumeDevice != "" {
		err = CheckDevicePath(choices.VolumeDevice)
	}
	if err == nil {
		return record{Device: choices.VolumeDevice, Builds: choices.Builds, Phase: phaseMade, rebuilt: true}, nil
	}
	if _, fileErr := v.Host.Stat(v.Paths.LoopFile); fileErr != nil {
		return record{}, fmt.Errorf("%w; nor can the install's choices: %w", damaged, err)
	}
	return record{Phase: phaseMade, rebuilt: true}, nil
}

func parseRecord(data []byte) (record, error) {
	var rec record
	if err := json.Unmarshal(data, &rec); err != nil {
		return record{}, err
	}
	if rec.Phase != phaseMaking && rec.Phase != phaseMade && rec.Phase != phaseKept {
		return record{}, fmt.Errorf("unknown phase %q", rec.Phase)
	}
	if rec.Device != "" {
		if err := CheckDevicePath(rec.Device); err != nil {
			return record{}, fmt.Errorf("names %s: %w", rec.Device, err)
		}
	}
	return rec, nil
}

// IsMade says whether a record (/etc/fastploy/volumes.json) is of a volume filesystem made and in use: then the
// preflight leaves its target alone, since step 6 never formats it again. A damaged one counts as made (rebuildRecord).
func IsMade(data []byte) bool {
	rec, err := parseRecord(data)
	return err != nil || rec.Phase == phaseMade
}

// ChoiceOf is the choice a record was made with, and false when it cannot be read.
func ChoiceOf(data []byte) (Choice, bool) {
	rec, err := parseRecord(data)
	return Choice{Device: rec.Device, Builds: rec.Builds}, err == nil
}

// state is the choice the volume filesystem in use was made with, or ErrNotMade.
func (v Volumes) state() (Choice, error) {
	rec, exists, err := v.readRecord()
	if err != nil {
		return Choice{}, err
	}
	if !exists || rec.Phase != phaseMade {
		return Choice{}, ErrNotMade
	}
	return Choice{Device: rec.Device, Builds: rec.Builds}, nil
}

func (v Volumes) writeRecord(choice Choice, phase string) error {
	data, _ := json.MarshalIndent(record{Device: choice.Device, Builds: choice.Builds, Phase: phase}, "", "  ")
	return v.writeIfChanged(v.Paths.State, append(data, '\n'), 0o600)
}

// Make makes the volume filesystem as install step 6 and its repair do, and mounts it. It formats only what holds no
// signature at all, and only while no filesystem was made on it (the record's "making"): a target that holds
// Fastploy's filesystem is kept with its data, and a made or kept one that lost it is refused rather than made again
// empty under its volumes. A device holding anything else is erased only with --wipe-volume-device, and only then. A
// loop file this make created is removed again when the make fails.
func (v Volumes) Make(ctx context.Context, choice Choice) (detail string, err error) {
	rec, exists, err := v.readRecord()
	if err != nil {
		return "", err
	}
	if exists && rec.Device != choice.Device {
		return "", fmt.Errorf("the volume filesystem is on %s: to move it, uninstall with --erase-data first",
			describe(Choice{Device: rec.Device}))
	}
	locked := exists && rec.Phase != phaseMaking
	device, created, err := v.attachForMake(ctx, choice, rec, exists, locked)
	createdFile := created
	defer func() {
		if created && err != nil {
			err = errors.Join(err, v.removeCreated(context.WithoutCancel(ctx)))
		}
	}()
	if err != nil {
		return "", err
	}
	formatted, err := v.formatIfEmpty(ctx, device, choice, locked)
	if err != nil {
		return "", err
	}
	if err := v.mount(ctx, device); err != nil {
		return "", err
	}
	created = false
	if err := v.writeRecord(choice, phaseMade); err != nil {
		return "", err
	}
	space, err := v.Host.Filesystem(v.Paths.Mount)
	if err != nil {
		return "", err
	}
	how := "kept with its data"
	if formatted {
		how = "made"
	}
	detail = fmt.Sprintf("The volume filesystem on %s, %s, is %s.", describe(choice), Gibs(space.SizeBytes), how)
	if createdFile {
		detail += fmt.Sprintf(" The loop file leaves %s free on the root.", Gibs(v.rootFree()))
	}
	return detail, nil
}

// removeCreated takes apart a loop file this make created and could not finish: its loop device, the file and the
// record of the make.
func (v Volumes) removeCreated(ctx context.Context) error {
	return errors.Join(v.detachLoops(ctx), v.Host.Remove(v.Paths.LoopFile), v.Host.Remove(v.Paths.State))
}

func describe(choice Choice) string {
	if choice.Device != "" {
		return choice.Device
	}
	return "a loop file"
}

// RootSpace is the root filesystem's free space and the reserve kept free there (Reserve), which the Agent's image
// collection follows. The reserve is the Builds role's when the volume filesystem's record says it was made with that
// role, else the Apps': a Server without a record, or with one the Agent cannot read, keeps the smaller one.
func (v Volumes) RootSpace() (freeBytes, reserveBytes int64, err error) {
	space, err := v.Host.Filesystem(v.Paths.Root)
	if err != nil {
		return 0, 0, err
	}
	rec, _, recordErr := v.readRecord()
	builds := recordErr == nil && rec.Builds
	return space.FreeBytes, Reserve(space.SizeBytes, builds), nil
}

func (v Volumes) rootFree() int64 {
	space, _ := v.Host.Filesystem(v.Paths.Root)
	return space.FreeBytes
}

// attachForMake returns the device to make the filesystem on: the named device, checked, or the loop file attached,
// created and sized when there is none and the filesystem was never made. A loop file shorter than any
// the plan makes is what an interrupted allocation of an older Agent left, and is never adopted.
func (v Volumes) attachForMake(ctx context.Context, choice Choice, rec record, exists, locked bool) (string, bool,
	error) {
	if choice.Device != "" {
		if err := CheckDevicePath(choice.Device); err != nil {
			return "", false, fmt.Errorf("volume device %s: %w", choice.Device, err)
		}
		_, err := v.Host.DeviceNumber(choice.Device)
		return choice.Device, false, err
	}
	info, err := v.Host.Stat(v.Paths.LoopFile)
	if err == nil && !locked && info.Size() < MinBytes {
		if err := v.Host.Remove(v.Paths.LoopFile); err != nil {
			return "", false, err
		}
		err = fs.ErrNotExist
	}
	created := false
	switch {
	case errors.Is(err, fs.ErrNotExist) && locked:
		return "", false, fmt.Errorf("the loop file %s is gone with the volumes it held: uninstall with "+
			"--erase-data, then install again", v.Paths.LoopFile)
	case errors.Is(err, fs.ErrNotExist):
		if err := v.createLoopFile(ctx, choice); err != nil {
			return "", false, err
		}
		created = true
	case err != nil:
		return "", false, err
	default:
		if err := v.checkReserve(choice, rec, exists); err != nil {
			return "", false, err
		}
		if _, err := v.refill(); err != nil {
			return "", false, err
		}
	}
	device, err := v.attachLoop(ctx)
	return device, created, err
}

// checkReserve refuses a loop file made with a smaller reserve than the role now asks, when the root no longer has
// that reserve free: the Builds role keeps 40 GiB for BuildKit, which the loop file would otherwise take.
func (v Volumes) checkReserve(choice Choice, rec record, exists bool) error {
	if !exists || !choice.Builds || rec.Builds {
		return nil
	}
	root, err := v.Host.Filesystem(v.Paths.Root)
	if err != nil {
		return err
	}
	if reserve := Reserve(root.SizeBytes, true); root.FreeBytes < reserve {
		return fmt.Errorf("the loop file %s leaves %s free on the root, under the reserve %s with the Builds role: "+
			"free space on the root, or erase the volume filesystem with `fastploy-agent uninstall --erase-data` "+
			"and install again", v.Paths.LoopFile, Gibs(root.FreeBytes), Gibs(reserve))
	}
	return nil
}

// createLoopFile preallocates the loop file at the size computed from the root's free space now. It is
// allocated beside its name and renamed only once whole and synced, so an interrupted allocation is never taken
// for a loop file.
func (v Volumes) createLoopFile(ctx context.Context, choice Choice) error {
	partial := v.Paths.LoopFile + ".new"
	if err := v.Host.Remove(partial); err != nil {
		return err
	}
	root, err := v.Host.Filesystem(v.Paths.Root)
	if err != nil {
		return err
	}
	plan := PlanLoop(root.SizeBytes, root.FreeBytes, choice.Builds)
	if shortfall := plan.Shortfall(); shortfall > 0 {
		return fmt.Errorf("loop file: root %s, %s free, reserve %s, loop file %s, %s short of the 20 GiB loop mode "+
			"needs: free space on the root or name a device for volumes with --volume-device", Gibs(plan.RootBytes),
			Gibs(plan.FreeBytes), Gibs(plan.ReserveBytes), Gibs(plan.LoopBytes), Gibs(shortfall))
	}
	// Install step 3 makes /var/lib/fastploy, but the filesystem must not depend on the order it is made in.
	directory := filepath.Dir(v.Paths.LoopFile)
	if _, err := v.Host.Run(ctx, "mkdir", "-p", "--mode", "0755", directory); err != nil {
		return err
	}
	if err := v.Host.Preallocate(partial, plan.LoopBytes); err != nil {
		return errors.Join(fmt.Errorf("preallocate the loop file: %w", err), v.Host.Remove(partial))
	}
	return v.Host.Rename(partial, v.Paths.LoopFile)
}

// formatIfEmpty formats the device when it holds no signature and no filesystem was made on it, or erases a device
// that holds something else when the person said it may be. The record says "making" before anything is written.
func (v Volumes) formatIfEmpty(ctx context.Context, device string, choice Choice, locked bool) (bool, error) {
	signatures, err := v.signatures(ctx, device)
	if err != nil {
		return false, err
	}
	switch {
	case IsVolumeFilesystem(signatures):
		return false, nil
	case locked:
		return false, fmt.Errorf("%s no longer holds the volume filesystem (%s): it is never made again over "+
			"its volumes; uninstall with --erase-data, then install again", device, ListSignatures(signatures))
	case len(signatures) > 0 && (choice.Device == "" || !choice.WipeDevice):
		return false, fmt.Errorf("%s holds %s: erase it with --wipe-volume-device, or name an empty device",
			describe(choice), ListSignatures(signatures))
	}
	if err := v.writeRecord(choice, phaseMaking); err != nil {
		return false, err
	}
	if len(signatures) > 0 {
		if _, err := v.Host.Run(ctx, "wipefs", "--all", device); err != nil {
			return false, err
		}
	}
	// -K: no discard, which would punch holes in the preallocated loop file and make it sparse.
	_, err = v.Host.Run(ctx, "mkfs.xfs", "-q", "-f", "-K", "-m", "crc=1,reflink=1", "-L", Label, device)
	return err == nil, err
}

// Signature is one of `wipefs --json`'s: a filesystem, a partition table or a RAID member, with its label if any.
type Signature struct {
	Type  string `json:"type"`
	Label string `json:"label"`
}

func (v Volumes) signatures(ctx context.Context, device string) ([]Signature, error) {
	output, err := v.Host.Run(ctx, "wipefs", "--no-act", "--json", "--output", "TYPE,LABEL", device)
	if err != nil {
		return nil, fmt.Errorf("the signatures on %s: %w", device, err)
	}
	return ParseSignatures(output)
}

// ParseSignatures reads `wipefs --no-act --json --output TYPE,LABEL`, which prints nothing for a device without any.
func ParseSignatures(output []byte) ([]Signature, error) {
	if len(bytes.TrimSpace(output)) == 0 {
		return nil, nil
	}
	var list struct {
		Signatures []Signature `json:"signatures"`
	}
	if err := json.Unmarshal(output, &list); err != nil {
		return nil, fmt.Errorf("wipefs: %w", err)
	}
	return list.Signatures, nil
}

// IsVolumeFilesystem is whether the signatures are exactly an XFS filesystem labelled as install labels it.
func IsVolumeFilesystem(signatures []Signature) bool {
	return len(signatures) == 1 && signatures[0].Type == "xfs" && signatures[0].Label == Label
}

// ListSignatures names the signatures' types, "gpt, ext4".
func ListSignatures(signatures []Signature) string {
	if len(signatures) == 0 {
		return "no filesystem"
	}
	names := []string{}
	for _, signature := range signatures {
		names = append(names, signature.Type)
	}
	return strings.Join(names, ", ")
}

// loopDevice is one row of `losetup --list --json --output NAME,MAJ:MIN`.
type loopDevice struct {
	Name   string `json:"name"`
	Number string `json:"maj:min"`
}

// attachLoop returns the loop device of the loop file, attaching it with direct I/O and 4,096-byte sectors when none
// is, and checks both: losetup falls back to buffered I/O without saying so when the root cannot do direct I/O. It
// turns the device's discards off, so a trim never punches holes in the preallocated loop file.
func (v Volumes) attachLoop(ctx context.Context) (string, error) {
	devices, err := v.loopsOf(ctx)
	if err != nil {
		return "", err
	}
	if len(devices) == 0 {
		output, err := v.Host.Run(ctx, "losetup", "--find", "--show", "--nooverlap", "--direct-io=on",
			"--sector-size", fmt.Sprint(LoopSectorBytes), v.Paths.LoopFile)
		if err != nil {
			return "", err
		}
		devices = []loopDevice{{Name: strings.TrimSpace(string(output))}}
	}
	device := v.pick(devices).Name
	err = v.checkLoop(device)
	if err == nil {
		err = v.Host.DisableDiscard(device)
	}
	if err != nil {
		if len(devices) == 1 && devices[0].Number == "" {
			if _, detachErr := v.Host.Run(context.WithoutCancel(ctx), "losetup", "--detach", device); !image.LoopGone(detachErr) {
				err = errors.Join(err, detachErr)
			}
		}
		return "", err
	}
	return device, nil
}

// pick is the loop device the volume filesystem is mounted from, or the first: two can be attached to one file
// (by hand, or by an older losetup without --nooverlap), and only the mounted one may be grown or checked.
func (v Volumes) pick(devices []loopDevice) loopDevice {
	if mounted, err := v.mountedNumber(); err == nil {
		for _, device := range devices {
			if device.Number == mounted {
				return device
			}
		}
	}
	return devices[0]
}

// loopsOf are the loop devices attached to the loop file itself, matched by its device and inode, so another
// container's loop file at the same path is never taken for it.
func (v Volumes) loopsOf(ctx context.Context) ([]loopDevice, error) {
	output, err := v.Host.Run(ctx, "losetup", "--list", "--json", "--output", "NAME,MAJ:MIN", "--associated",
		v.Paths.LoopFile)
	if err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(output)) == 0 {
		return nil, nil
	}
	var list struct {
		Loops []loopDevice `json:"loopdevices"`
	}
	if err := json.Unmarshal(output, &list); err != nil {
		return nil, fmt.Errorf("losetup: %w", err)
	}
	return list.Loops, nil
}

// checkLoop reads the loop device's direct I/O and sector size from sysfs.
func (v Volumes) checkLoop(device string) error {
	name := filepath.Base(device)
	for _, setting := range []struct{ file, want, what string }{
		{"loop/dio", "1", "direct I/O is off"},
		{"queue/logical_block_size", fmt.Sprint(LoopSectorBytes), "its sectors are not 4,096 bytes"},
	} {
		value, err := v.Host.ReadFile("/sys/block/" + name + "/" + setting.file)
		if err != nil {
			return fmt.Errorf("%s: %w", device, err)
		}
		if got := strings.TrimSpace(string(value)); got != setting.want {
			return fmt.Errorf("%s over %s: %s (%s is %s): the root filesystem cannot serve the loop file as the "+
				"volume filesystem needs; name a device for volumes with --volume-device", device, v.Paths.LoopFile,
				setting.what, setting.file, got)
		}
	}
	return nil
}

// mountedNumber is the device number mounted on the volume filesystem's mount point, "" when nothing is.
func (v Volumes) mountedNumber() (string, error) {
	data, err := v.Host.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return "", err
	}
	number := ""
	for line := range strings.SplitSeq(string(data), "\n") {
		if fields := strings.Fields(line); len(fields) > 4 && fields[4] == v.Paths.Mount {
			number = fields[2]
		}
	}
	return number, nil
}

// mount mounts device on the mount point unless it is mounted there already, and refuses anything else there.
func (v Volumes) mount(ctx context.Context, device string) error {
	want, err := v.Host.DeviceNumber(device)
	if err != nil {
		return err
	}
	mounted, err := v.mountedNumber()
	if err != nil || mounted == want {
		return err
	}
	if mounted != "" {
		return fmt.Errorf("%s holds another filesystem (%s), not the volume filesystem on %s", v.Paths.Mount,
			mounted, device)
	}
	if _, err := v.Host.Run(ctx, "mkdir", "-p", "--mode", "0711", v.Paths.Mount); err != nil {
		return err
	}
	// Nothing may write into the mount point while the filesystem is not mounted on it: what did would fill the
	// root and vanish under the mount.
	if err := v.Host.SetImmutable(v.Paths.Mount, true); err != nil {
		return err
	}
	if _, err := v.Host.Run(ctx, "mount", "-t", "xfs", "-o", mountOptions, device, v.Paths.Mount); err != nil {
		return err
	}
	_, err = v.Host.Run(ctx, "chmod", "0711", v.Paths.Mount)
	return err
}

// mountOptions: no access times, 64-bit inodes, and no device nodes or setuid programs from volumes.
const mountOptions = "noatime,inode64,nodev,nosuid"

// device is the block device the made filesystem is on: the named device, once udev has linked it, or the loop
// file's attached loop device.
func (v Volumes) device(ctx context.Context, choice Choice) (string, error) {
	if choice.Device != "" {
		return choice.Device, v.waitForDevice(ctx, choice.Device)
	}
	warning, err := v.refill()
	if err != nil {
		return "", err
	}
	if warning != "" {
		slog.Warn(warning)
	}
	return v.attachLoop(ctx)
}

// waitForDevice waits up to DeviceWait for udev to create the named device's link at boot. A unit dependency on the
// device's unit would do the same where udev runs, but never starts in a container, which has no device units.
func (v Volumes) waitForDevice(ctx context.Context, device string) error {
	deadline := time.Now().Add(v.DeviceWait)
	for {
		_, err := v.Host.DeviceNumber(device)
		if err == nil || !time.Now().Before(deadline) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

// refill fills any hole a trim punched in the loop file, so it holds its whole size on the root again, when the
// root has the room; when it has not, it says so and the filesystem is mounted all the same.
func (v Volumes) refill() (string, error) {
	info, err := v.Host.Stat(v.Paths.LoopFile)
	if errors.Is(err, fs.ErrNotExist) {
		return "", fmt.Errorf("the loop file %s is gone", v.Paths.LoopFile)
	}
	if err != nil {
		return "", err
	}
	warning, err := v.sparse(info.Size())
	if err != nil || warning == "" {
		return "", err
	}
	root, err := v.Host.Filesystem(v.Paths.Root)
	if err != nil {
		return "", err
	}
	allocated, _ := v.Host.AllocatedBytes(v.Paths.LoopFile)
	if info.Size()-allocated > root.FreeBytes {
		return warning, nil
	}
	return "", v.Host.Allocate(v.Paths.LoopFile, info.Size())
}

// sparse says how much of the loop file the root holds when it is not all, "" when it is.
func (v Volumes) sparse(size int64) (string, error) {
	allocated, err := v.Host.AllocatedBytes(v.Paths.LoopFile)
	if err != nil || allocated >= size {
		return "", err
	}
	root, err := v.Host.Filesystem(v.Paths.Root)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("The volume filesystem is mounted, but the loop file holds %s of its %s on the root, which "+
		"has %s free: volumes may fail to write before the filesystem is full. Free space on the root, then run "+
		"`fastploy-agent repair`.", Gibs(allocated), Gibs(size), Gibs(root.FreeBytes)), nil
}

// Boot is fastploy-volumes.service: it attaches the made filesystem's loop file, checks its direct I/O and mounts
// the filesystem. It never formats anything. A damaged record is written again once the filesystem it must name is
// mounted.
func (v Volumes) Boot(ctx context.Context) error {
	rec, _, err := v.readRecord()
	if err != nil {
		return err
	}
	choice, err := v.state()
	if err != nil {
		return err
	}
	device, err := v.device(ctx, choice)
	if err != nil {
		return err
	}
	signatures, err := v.signatures(ctx, device)
	if err != nil {
		return err
	}
	if !IsVolumeFilesystem(signatures) {
		return fmt.Errorf("%s does not hold the volume filesystem (%s)", device, ListSignatures(signatures))
	}
	if err := v.mount(ctx, device); err != nil || !rec.rebuilt {
		return err
	}
	slog.Error("the volume filesystem's record was damaged: it is written again", "file", v.Paths.State,
		"filesystem", describe(choice))
	return v.writeRecord(choice, phaseMade)
}

// Mounted says whether the made filesystem is mounted from its device, attached as it must be.
func (v Volumes) Mounted(ctx context.Context, choice Choice) (bool, error) {
	var device string
	if choice.Device != "" {
		device = choice.Device
	} else {
		devices, err := v.loopsOf(ctx)
		if err != nil || len(devices) == 0 {
			return false, err
		}
		device = v.pick(devices).Name
		if v.checkLoop(device) != nil {
			return false, nil
		}
	}
	want, err := v.Host.DeviceNumber(device)
	if err != nil {
		return false, nil
	}
	mounted, err := v.mountedNumber()
	return err == nil && mounted == want, err
}

func (v Volumes) writeIfChanged(path string, content []byte, mode fs.FileMode) error {
	if current, err := v.Host.ReadFile(path); err == nil && bytes.Equal(current, content) {
		return nil
	}
	return v.Host.WriteFile(path, content, mode)
}
