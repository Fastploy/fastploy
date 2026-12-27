package volumes

import (
	"errors"
	"io/fs"
	"path/filepath"
)

// heldName is the file on the volume filesystem that holds the part of its loop file the root has back (Keeper). It
// is never read or written: its blocks are only reserved.
const heldName = "held"

func (v Volumes) heldPath() string { return filepath.Join(v.Paths.Mount, heldName) }

// HeldBytes is how much of the volume filesystem the root has back, 0 on a named device.
func (v Volumes) HeldBytes() (int64, error) {
	info, err := v.Host.Stat(v.heldPath())
	if errors.Is(err, fs.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

// Space is what Volumes may fill: the volume filesystem without the part the root has back, and with what of that
// part the root could give again while it keeps its reserve.
func (v Volumes) Space() (Space, error) {
	mounted, err := v.Host.Filesystem(v.Paths.Mount)
	if err != nil {
		return Space{}, err
	}
	held, err := v.HeldBytes()
	if err != nil || held == 0 {
		return mounted, err
	}
	free, reserve, err := v.RootSpace()
	if err != nil {
		return Space{}, err
	}
	takeable := min(held, max(free-reserve, 0))
	return Space{SizeBytes: mounted.SizeBytes - held + takeable, FreeBytes: mounted.FreeBytes + takeable}, nil
}
