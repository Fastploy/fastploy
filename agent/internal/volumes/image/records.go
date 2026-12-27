package image

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Volume is meta/v/<name>.json: what the Agent knows about a volume beyond its image file.
type Volume struct {
	Name      string    `json:"name"`
	SizeBytes int64     `json:"sizeBytes"`
	Created   time.Time `json:"created"`
	// Source names the snapshot or volume this one was cloned from (Source.String), empty for a new volume.
	Source string `json:"source,omitempty"`
	// Replaces names the volume this copy takes the place of: the two share its room until that one is deleted.
	Replaces string `json:"replaces,omitempty"`
	// Incoming is set while the volume is still being copied here from another Server: nothing mounts it.
	Incoming *Incoming `json:"incoming,omitempty"`
	// Moved is set once a copy from another Server ended here.
	Moved *Moved `json:"moved,omitempty"`
}

// Moved is the control plane's id of the Volume a move brought here, and when its copy was complete.
type Moved struct {
	AppVolume string    `json:"appVolume"`
	At        time.Time `json:"at"`
}

// Incoming is how far a copy from another Server got: its name and the last round written whole, or roundUnderWay.
type Incoming struct {
	Copy  string `json:"copy"`
	Round int    `json:"round"`
}

// Snapshot is meta/s/<name>.json.
type Snapshot struct {
	Name         string    `json:"name"`
	SourceVolume string    `json:"sourceVolume"`
	SizeBytes    int64     `json:"sizeBytes"`
	Created      time.Time `json:"created"`
	// BlockedMicroseconds is how long writers to the mounted volume waited for the copy: from the start of the freeze
	// to the end of the thaw. 0 for a volume that was not mounted.
	BlockedMicroseconds int64 `json:"blockedMicroseconds,omitempty"`
}

// readRecord reads a record; found is false when there is none.
func readRecord[T any](path string) (record T, found bool, err error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return record, false, nil
	}
	if err != nil {
		return record, false, err
	}
	if err := json.Unmarshal(data, &record); err != nil {
		return record, false, fmt.Errorf("record %s: %w", path, err)
	}
	return record, true, nil
}

// writeRecord replaces a record atomically: a temporary file, fsync, rename, and an fsync of the directory.
func writeRecord(path string, record any) error {
	data, err := json.Marshal(record)
	if err != nil {
		return err
	}
	temporary := path + ".tmp"
	file, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := file.Write(append(data, '\n')); err != nil {
		file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(temporary, path); err != nil {
		return err
	}
	return syncDirectory(filepath.Dir(path))
}

func syncDirectory(path string) error {
	directory, err := os.Open(path)
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

// readRecords reads every record in a directory, sorted by name.
func readRecords[T any](directory string) ([]T, error) {
	entries, err := os.ReadDir(directory)
	if err != nil {
		return nil, err
	}
	var records []T
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		record, found, err := readRecord[T](filepath.Join(directory, entry.Name()))
		if err != nil {
			return nil, err
		}
		if found {
			records = append(records, record)
		}
	}
	return records, nil
}

// allocatedBytes is the space promised to the volumes: the sum of their sizes, where a copy and the volume it replaces
// count as the larger of the two. A volume shares its room with its oldest copy only, and a copy that shares its
// volume's room gives none to a copy of its own, so deleting any of them never raises the sum.
func allocatedBytes(volumes []Volume) int64 {
	unshared := make(map[string]int64, len(volumes))
	var sum int64
	for _, volume := range volumes {
		unshared[volume.Name] = volume.SizeBytes
		sum += volume.SizeBytes
	}
	copies := slices.DeleteFunc(slices.Clone(volumes), func(volume Volume) bool {
		_, there := unshared[volume.Replaces]
		return !there
	})
	for _, copy := range copies {
		delete(unshared, copy.Name)
	}
	slices.SortStableFunc(copies, func(a, b Volume) int { return a.Created.Compare(b.Created) })
	for _, copy := range copies {
		sum -= min(copy.SizeBytes, unshared[copy.Replaces])
		delete(unshared, copy.Replaces)
	}
	return sum
}

func snapshotsOf(snapshots []Snapshot, volume string) int {
	count := 0
	for _, snapshot := range snapshots {
		if snapshot.SourceVolume == volume {
			count++
		}
	}
	return count
}
