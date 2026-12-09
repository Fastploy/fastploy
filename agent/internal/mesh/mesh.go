// Package mesh is a Server's wg0: kernel WireGuard configured through wgctrl from the control plane's mesh document
// (mesh.config), kept on disk so `fastploy-agent boot mesh` brings wg0 up before the Server's containers start, with
// the control plane unreachable. Each peer's AllowedIPs carry its mesh address and its containers' subnet. A revision
// changes only the peers it changes, so healthy peers keep their sessions; a path change the document marks as a trial
// is checked with a ping over wg0 and reverted on its own. The package also reads the outside probe's datagrams the
// firewall logs to NFLOG group 5182 and sends the mesh report.
package mesh

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	// Interface is the mesh's WireGuard interface.
	Interface = "wg0"
	// MTU leaves room for WireGuard's 60 bytes over IPv4 on a 1,340-byte underlay, the smallest that must work.
	MTU = 1280
	// ListenPort is UDP 51820, which the firewall opens on public interfaces.
	ListenPort = 51820
)

// Paths are where the mesh keeps its key and its document.
type Paths struct {
	Directory string
	Key       string
	State     string
}

// SystemPaths are the running Server's.
func SystemPaths() Paths {
	return PathsIn("/var/lib/fastploy/mesh")
}

// PathsIn are the mesh's files in directory.
func PathsIn(directory string) Paths {
	return Paths{Directory: directory, Key: filepath.Join(directory, "wg.key"), State: filepath.Join(directory, "state.json")}
}

// State is the document wg0 runs, as last applied: the control plane's revision and the document with every trial
// that was reverted set back, so a boot brings back the paths that worked.
type State struct {
	Revision string        `json:"revision"`
	Document v1.MeshConfig `json:"document"`
}

// LoadState reads the applied document, or nil before the first one.
func LoadState(paths Paths) (*State, error) {
	data, err := os.ReadFile(paths.State)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var state State
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&state); err != nil {
		return nil, fmt.Errorf("%s is not valid: %w", paths.State, err)
	}
	return &state, nil
}

// SaveState writes state to a temporary file beside it, syncs it and renames it into place, so a crash leaves the old
// document or the new one.
func SaveState(paths Paths, state State) error {
	encoded, err := json.Marshal(state)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(paths.Directory, 0o700); err != nil {
		return err
	}
	return writeAtomic(paths.State, encoded)
}

// LoadOrCreateKey reads wg0's private key, generating it on first use. The key is never replaced: the control plane
// knows the Server's mesh by its public half.
func LoadOrCreateKey(paths Paths) (wgtypes.Key, error) {
	key, err := LoadKey(paths)
	if err == nil || !errors.Is(err, fs.ErrNotExist) {
		return key, err
	}
	generated, err := wgtypes.GeneratePrivateKey()
	if err != nil {
		return wgtypes.Key{}, err
	}
	if err := os.MkdirAll(paths.Directory, 0o700); err != nil {
		return wgtypes.Key{}, err
	}
	if err := writeAtomic(paths.Key, []byte(generated.String()+"\n")); err != nil {
		return wgtypes.Key{}, err
	}
	return generated, nil
}

// LoadKey reads wg0's private key, refusing one another user could read.
func LoadKey(paths Paths) (wgtypes.Key, error) {
	info, err := os.Lstat(paths.Key)
	if err != nil {
		return wgtypes.Key{}, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 {
		return wgtypes.Key{}, fmt.Errorf("%s must be a regular file only its owner can read", paths.Key)
	}
	data, err := os.ReadFile(paths.Key)
	if err != nil {
		return wgtypes.Key{}, err
	}
	return wgtypes.ParseKey(string(bytes.TrimSpace(data)))
}

func writeAtomic(path string, data []byte) error {
	suffix := make([]byte, 6)
	if _, err := rand.Read(suffix); err != nil {
		return err
	}
	temporary := fmt.Sprintf("%s.%x", path, suffix)
	file, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = file.Write(data)
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(temporary, path)
	}
	if err != nil {
		_ = os.Remove(temporary)
	}
	return err
}
