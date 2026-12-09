// SPDX-License-Identifier: Apache-2.0

// Package archive is the stream a volume copy (volumes.copy) carries between two Servers: a volume's files
// as a tar stream that ends with a manifest of every entry, each regular file with its SHA-256, so the receiver checks
// every file it wrote against what the sender read. It is the format of the backup runner's volume engine
// (backup-runner/internal/volumearchive), whose module the Agent's cannot import, kept the same here; a
// summary also carries the manifest's SHA-256, which both sides report so the control plane sees one manifest.
package archive

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
)

const (
	// manifestRecord is the PAX record that marks the archive's last entry as its manifest, a file whose content is
	// the manifest: no file of the Volume carries it. Not the PAX record of a global header, which tar caps at 1 MiB,
	// less than the manifest of a Volume of ten thousand files.
	manifestRecord  = "FASTPLOY.volume-manifest"
	manifestVersion = "1"
	manifestName    = "fastploy-volume-manifest"
	// maxManifestBytes is the largest manifest read: one of several million files.
	maxManifestBytes = 1 << 30
	// rootName is the entry of the Volume's root directory, whose owner, mode and attributes it keeps too.
	rootName = "."
	// xattrPrefix is the PAX prefix of an extended attribute, as GNU tar and Go's archive/tar write it.
	xattrPrefix = "SCHILY.xattr."
)

// ErrMismatch is an archive whose files are not those its manifest lists: altered, missing, extra, or no manifest.
var ErrMismatch = errors.New("the volume archive does not match its manifest")

// ErrUnsupported is a file a copy cannot carry: a socket, a pipe or a device.
var ErrUnsupported = errors.New("a volume copy cannot carry sockets, pipes or devices")

// Manifest lists every entry of the archive in order: its name, its kind (a tar type flag), and for a regular file its
// size and SHA-256, for a link its target.
type Manifest struct {
	Version int     `json:"version"`
	Entries []Entry `json:"entries"`
}

// Entry is one entry of the manifest.
type Entry struct {
	Name   string `json:"name"`
	Kind   string `json:"kind"`
	Size   int64  `json:"size,omitempty"`
	SHA256 string `json:"sha256,omitempty"`
	Link   string `json:"link,omitempty"`
}

// Summary is what an archive held: its entries by kind, the bytes of its regular files, and the SHA-256 of its
// manifest in hex.
type Summary struct {
	Files, Directories, Links int
	Bytes                     int64
	Manifest                  string
}

func (s *Summary) add(entry Entry) {
	switch entry.Kind {
	case kindFile:
		s.Files++
		s.Bytes += entry.Size
	case kindDirectory:
		s.Directories++
	default:
		s.Links++
	}
}

const (
	kindFile      = "file"
	kindDirectory = "directory"
	kindSymlink   = "symlink"
	kindHardLink  = "hardlink"
)

func encodeManifest(manifest Manifest) (string, error) {
	data, err := json.Marshal(manifest)
	return string(data), err
}

// digest is the SHA-256 of a manifest's encoding: equal on both sides of a copy when both hold the same entries.
func digest(encoded string) string {
	sum := sha256.Sum256([]byte(encoded))
	return hex.EncodeToString(sum[:])
}

func decodeManifest(value string) (Manifest, error) {
	var manifest Manifest
	if err := json.Unmarshal([]byte(value), &manifest); err != nil {
		return Manifest{}, fmt.Errorf("%w: the manifest cannot be read: %v", ErrMismatch, err)
	}
	if manifest.Version != 1 {
		return Manifest{}, fmt.Errorf("%w: manifest version %d", ErrMismatch, manifest.Version)
	}
	return manifest, nil
}

// compare checks what was read against the manifest, entry by entry and in order.
func compare(read []Entry, manifest Manifest) error {
	if len(read) != len(manifest.Entries) {
		return fmt.Errorf("%w: it holds %d entries and its manifest lists %d", ErrMismatch, len(read),
			len(manifest.Entries))
	}
	for index, entry := range read {
		if entry != manifest.Entries[index] {
			return fmt.Errorf("%w: %s is not as the manifest lists it", ErrMismatch, entry.Name)
		}
	}
	return nil
}
