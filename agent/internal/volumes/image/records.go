package image

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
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

// allocatedBytes is the sum of the volumes' sizes, the space promised on the filesystem.
func allocatedBytes(volumes []Volume) int64 {
	var sum int64
	for _, volume := range volumes {
		sum += volume.SizeBytes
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
