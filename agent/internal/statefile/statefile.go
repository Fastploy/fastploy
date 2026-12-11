// Package statefile writes the documents and the state the Agent keeps on disk, so that a power cut leaves each whole,
// and names one that cannot be read all the same, as after a disk error: its reader goes on without it and has it made
// again.
package statefile

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// ErrDamaged is a file whose content is not what the Agent writes there. Reading it again does not help, and nothing
// it says may be trusted.
var ErrDamaged = errors.New("cannot be read")

// Damaged is ErrDamaged for the file at path, and why.
func Damaged(path string, reason error) error {
	return fmt.Errorf("%s %w: %w", path, ErrDamaged, reason)
}

// syncFile flushes a file or a directory to the disk; tests replace it.
var syncFile = func(file *os.File) error { return file.Sync() }

// Write replaces path with data: a temporary file beside it, flushed to the disk, then renamed over it, and the
// directory flushed. A crash leaves the old file or the new one, and never loses a rename Write returned from.
func Write(path string, data []byte, mode os.FileMode) error {
	suffix := make([]byte, 6)
	if _, err := rand.Read(suffix); err != nil {
		return err
	}
	temporary := path + "." + hex.EncodeToString(suffix)
	if err := writeSynced(temporary, data, mode); err != nil {
		_ = os.Remove(temporary)
		return err
	}
	if err := os.Rename(temporary, path); err != nil {
		_ = os.Remove(temporary)
		return err
	}
	directory, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	return errors.Join(syncFile(directory), directory.Close())
}

func writeSynced(path string, data []byte, mode os.FileMode) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, err = file.Write(data)
	if err == nil {
		// The umask may have taken bits off.
		err = file.Chmod(mode)
	}
	if err == nil {
		err = syncFile(file)
	}
	return errors.Join(err, file.Close())
}
