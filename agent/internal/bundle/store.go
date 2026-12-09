package bundle

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"

	"github.com/fastploy/fastploy/agent/internal/release"
)

// Store keeps the installed bundle: Directory/<version>/bundle.json with the runtime's programs it pins for the
// Server's architecture beside it, each by its component's name, and Directory/current.json naming it, and the bundle
// installed before it, which a runtime that fails its check goes back to. Every file is
// written to a temporary name, synced and renamed, so a crash leaves the old bundle or the new one.
type Store struct {
	Directory string
}

// SystemStore is the running Server's store.
func SystemStore() Store {
	return Store{Directory: "/var/lib/fastploy/bundle"}
}

// Installed names the bundle a Server installed: its version and the SHA-256 of its bundle.json.
type Installed struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

// Installed returns the installed bundle, or nil before the first.
func (s Store) Installed() (*Installed, error) {
	data, err := os.ReadFile(filepath.Join(s.Directory, "current.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var installed Installed
	if err := json.Unmarshal(data, &installed); err != nil || !sha256Hex.MatchString(installed.SHA256) ||
		!version.MatchString(installed.Version) {
		return nil, fmt.Errorf("the installed bundle's record cannot be read")
	}
	return &installed, nil
}

func (s Store) directory(version string) string { return filepath.Join(s.Directory, version) }

// program is a kept program of a bundle version, when it is still the binary its pin names.
func (s Store) program(version, name string, binary Binary) ([]byte, error) {
	data, err := os.ReadFile(filepath.Join(s.directory(version), name))
	if err != nil {
		return nil, err
	}
	return data, binary.check(data)
}

// ErrNoBundle is a Server that holds no Server bundle with its runtime's programs yet.
var ErrNoBundle = errors.New("this Server holds no Server bundle yet")

// Source is the installed bundle and the directory that holds its runtime's programs for architecture, each checked
// against its pin, which install step 8 puts in place. ErrNoBundle before the first bundle, or while one of its
// programs is missing or changed: the next bundle.apply downloads it again.
func (s Store) Source(architecture string) (string, Bundle, error) {
	installed, err := s.Installed()
	if err != nil || installed == nil {
		return "", Bundle{}, errors.Join(ErrNoBundle, err)
	}
	_, bundle, err := s.read(*installed)
	if err != nil {
		return "", Bundle{}, errors.Join(ErrNoBundle, err)
	}
	for name, binary := range bundle.Programs(architecture) {
		if _, err := s.program(bundle.Version, name, binary); err != nil {
			return "", Bundle{}, errors.Join(ErrNoBundle, fmt.Errorf("its %s: %w", name, err))
		}
	}
	return s.directory(bundle.Version), bundle, nil
}

// read is the installed bundle.json, checked again against the SHA-256 its record names.
func (s Store) read(installed Installed) ([]byte, Bundle, error) {
	raw, err := os.ReadFile(filepath.Join(s.Directory, installed.Version, "bundle.json"))
	if err != nil {
		return nil, Bundle{}, err
	}
	bundle, err := Parse(raw, release.BundlePin{Version: installed.Version, SHA256: installed.SHA256})
	return raw, bundle, err
}

// Install keeps a verified bundle with its verified programs, by name, as the installed one. The bundle installed
// before it is kept too, so a runtime that fails its check can go back to it (Restore).
func (s Store) Install(bundle Bundle, raw []byte, programs map[string][]byte) error {
	if err := os.MkdirAll(s.Directory, 0o700); err != nil {
		return err
	}
	before, err := s.Installed()
	if err != nil {
		// A record that cannot be read names nothing to go back to.
		before = nil
	}
	staging, err := os.MkdirTemp(s.Directory, ".install-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(staging)
	if err := writeFile(filepath.Join(staging, "bundle.json"), raw); err != nil {
		return err
	}
	for name, data := range programs {
		if err := writeFile(filepath.Join(staging, name), data); err != nil {
			return err
		}
	}
	target := filepath.Join(s.Directory, bundle.Version)
	previous := target + ".previous"
	if err := os.RemoveAll(previous); err != nil {
		return err
	}
	if err := os.Rename(target, previous); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.Rename(staging, target); err != nil {
		return err
	}
	record, err := json.Marshal(Installed{Version: bundle.Version, SHA256: digest(raw)})
	if err != nil {
		return err
	}
	if err := writeFile(filepath.Join(s.Directory, "current.json"), record); err != nil {
		return err
	}
	if before != nil && before.Version != bundle.Version {
		return s.prune(bundle.Version, before.Version)
	}
	return s.prune(bundle.Version)
}

// Restore names installed, the bundle installed before the current one, as the installed one again, and deletes the
// rest: its directory is still there when the current one's Install kept it.
func (s Store) Restore(installed Installed) error {
	if _, _, err := s.read(installed); err != nil {
		return fmt.Errorf("the Server bundle %s is not kept: %w", installed.Version, err)
	}
	record, err := json.Marshal(installed)
	if err != nil {
		return err
	}
	if err := writeFile(filepath.Join(s.Directory, "current.json"), record); err != nil {
		return err
	}
	return s.prune(installed.Version)
}

// prune deletes every bundle directory but the ones to keep, the staging directories of installs a crash cut short
// among them. The Agent runs one work item at a time, so no other install is under way.
func (s Store) prune(keep ...string) error {
	entries, err := os.ReadDir(s.Directory)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() && !slices.Contains(keep, entry.Name()) {
			if err := os.RemoveAll(filepath.Join(s.Directory, entry.Name())); err != nil {
				return err
			}
		}
	}
	return nil
}

// writeFile replaces path with data, 0600, synced to disk before it is renamed into place.
func writeFile(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".write-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	if closed := file.Close(); err == nil {
		err = closed
	}
	if err != nil {
		return err
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return err
	}
	directory, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync()
}

// Current is the bundle the Server installed, or nil before the first one.
func (s Store) Current() (*Bundle, error) {
	installed, err := s.Installed()
	if err != nil || installed == nil {
		return nil, err
	}
	_, bundle, err := s.read(*installed)
	if err != nil {
		return nil, err
	}
	return &bundle, nil
}

// Program is a runtime program the installed bundle keeps for architecture, checked again against its pin.
func (s Store) Program(name, architecture string) ([]byte, error) {
	current, err := s.Current()
	if err != nil || current == nil {
		return nil, errors.Join(ErrNoBundle, err)
	}
	binary, ok := current.Programs(architecture)[name]
	if !ok {
		return nil, fmt.Errorf("the Server bundle %s ships no %s for %s", current.Version, name, architecture)
	}
	return s.program(current.Version, name, binary)
}
