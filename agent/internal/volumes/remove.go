package volumes

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"slices"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

// Remove unmounts the volume filesystem and detaches its loop device, and says what it erased. With erase it erases
// it: the loop file is deleted, and a named device that holds the volume filesystem has its signatures wiped; the
// target comes from the record, so an erase after an uninstall that kept the data still finds the device. Without,
// the filesystem stays with its data and the record says it is kept: the next install keeps it, and never formats
// its target.
func (v Volumes) Remove(ctx context.Context, erase bool) (string, error) {
	rec, exists, err := v.readRecord()
	if err != nil {
		return "", err
	}
	mounted, err := v.mountedNumber()
	if err != nil {
		return "", err
	}
	if err := v.detachImageLoops(ctx, rec, mounted); err != nil {
		return "", err
	}
	if mounted != "" {
		if _, err := v.Host.Run(ctx, "umount", v.Paths.Mount); err != nil {
			return "", err
		}
	}
	if _, err := v.Host.Stat(v.Paths.Mount); err == nil {
		if err := v.Host.SetImmutable(v.Paths.Mount, false); err != nil {
			return "", err
		}
	}
	if rec.Device == "" {
		if err := v.detachLoops(ctx); err != nil {
			return "", err
		}
	}
	detail := ""
	if erase {
		if detail, err = v.erase(ctx, rec, exists); err != nil {
			return "", err
		}
	}
	_, _ = v.Host.Run(ctx, "rmdir", "--ignore-fail-on-non-empty", v.Paths.Mount)
	if erase || !exists || rec.Phase == phaseMaking {
		// A make that never finished leaves nothing to keep.
		return detail, v.Host.Remove(v.Paths.State)
	}
	return detail, v.writeRecord(Choice{Device: rec.Device, Builds: rec.Builds}, phaseKept)
}

func (v Volumes) detachLoops(ctx context.Context) error {
	if _, err := v.Host.Stat(v.Paths.LoopFile); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	devices, err := v.loopsOf(ctx)
	if err != nil {
		return err
	}
	for _, device := range devices {
		if _, err := v.Host.Run(ctx, "losetup", "--detach", device.Name); err != nil && !image.LoopGone(err) {
			return err
		}
		if err := v.Host.ForgetLoop(device.Name); err != nil {
			return err
		}
	}
	return nil
}

// detachImageLoops detaches every loop device whose backing file lies in the volume filesystem: the volumes' images,
// which may be attached from another mount namespace. Left attached, they hold the filesystem, and with it the loop
// file's disk space, after the uninstall erased it. One still mounted clears itself once it is unmounted.
func (v Volumes) detachImageLoops(ctx context.Context, rec record, mounted string) error {
	numbers := []string{mounted}
	if rec.Device != "" {
		if number, err := v.Host.DeviceNumber(rec.Device); err == nil {
			numbers = append(numbers, number)
		}
	} else if _, err := v.Host.Stat(v.Paths.LoopFile); err == nil {
		devices, err := v.loopsOf(ctx)
		if err != nil {
			return err
		}
		for _, device := range devices {
			numbers = append(numbers, device.Number)
		}
	}
	output, err := v.Host.Run(ctx, "losetup", "--list", "--json", "--output", "NAME,BACK-MAJ:MIN")
	if err != nil || len(bytes.TrimSpace(output)) == 0 {
		return err
	}
	var list struct {
		Loops []struct {
			Name    string `json:"name"`
			Backing string `json:"back-maj:min"`
		} `json:"loopdevices"`
	}
	if err := json.Unmarshal(output, &list); err != nil {
		return fmt.Errorf("losetup: %w", err)
	}
	for _, loop := range list.Loops {
		if loop.Backing == "" || !slices.Contains(numbers, loop.Backing) {
			continue
		}
		if _, err := v.Host.Run(ctx, "losetup", "--detach", loop.Name); err != nil && !image.LoopGone(err) {
			return err
		}
	}
	return nil
}

// erase deletes the loop file, or wipes the named device the record names, only when it holds the volume
// filesystem: a device that was never made into one, or was reused since, is left as it is. It says what it did.
func (v Volumes) erase(ctx context.Context, rec record, exists bool) (string, error) {
	if rec.Device == "" {
		if _, err := v.Host.Stat(v.Paths.LoopFile); errors.Is(err, fs.ErrNotExist) {
			if !exists {
				return "Nothing was erased: this Server has no volume filesystem.", nil
			}
			return "Nothing was erased: the loop file is gone.", nil
		}
		return "The loop file " + v.Paths.LoopFile + " is erased.", v.Host.Remove(v.Paths.LoopFile)
	}
	signatures, err := v.signatures(ctx, rec.Device)
	if err != nil {
		return "", err
	}
	if !IsVolumeFilesystem(signatures) {
		return fmt.Sprintf("Nothing was erased: %s no longer holds the volume filesystem (%s), so it is left as it is.",
			rec.Device, ListSignatures(signatures)), nil
	}
	if _, err := v.Host.Run(ctx, "wipefs", "--all", rec.Device); err != nil {
		return "", err
	}
	return "The volume filesystem on " + rec.Device + " is erased.", nil
}
