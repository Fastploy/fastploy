// Package bundle is the Server bundle: bundle.json, built by tools/server-bundle.mjs from setup/server-bundle/ and
// pinned by SHA-256 in the signed release.json. It pins the Agent and the runtime a Server runs, each binary by
// architecture with its SHA-256 and size: containerd, its runc shim, runc, fastploy-proxy and fastploy-init. A Server
// verifies every byte against those pins, refuses a bundle that expired, and keeps the one it installed under
// /var/lib/fastploy/bundle/<version>/.
package bundle

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"time"

	"github.com/fastploy/fastploy/agent/internal/release"
)

// Schema is the bundle.json format this Agent reads.
const Schema = 1

// Bundle is bundle.json.
type Bundle struct {
	Schema    int       `json:"schema"`
	Version   string    `json:"version"`
	IssuedAt  time.Time `json:"issuedAt"`
	ExpiresAt time.Time `json:"expiresAt"`
	Agent     Component `json:"agent"`
	Runtime   Runtime   `json:"runtime"`
}

// Component is one program the bundle pins: its version and its binary for each architecture. A runtime component
// whose binaries are empty is pinned by version only.
type Component struct {
	Version  string            `json:"version"`
	Binaries map[string]Binary `json:"binaries"`
}

// Binary is a file of the release, `<component>-linux-<architecture>`, by the SHA-256 and size of its exact bytes.
type Binary struct {
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// Runtime is the container runtime a Server runs: containerd 2.x, its runc shim and runc as
// fastploy-containerd.service, the proxy on Web traffic Servers, and every container's entrypoint.
type Runtime struct {
	Containerd Component `json:"containerd"`
	Shim       Component `json:"containerd-shim-runc-v2"`
	Runc       Component `json:"runc"`
	Proxy      Component `json:"fastploy-proxy"`
	Init       Component `json:"fastploy-init"`
}

// components names each runtime component as bundle.json and the release's files do.
func (r Runtime) components() map[string]Component {
	return map[string]Component{
		"containerd":              r.Containerd,
		"containerd-shim-runc-v2": r.Shim,
		"runc":                    r.Runc,
		"fastploy-proxy":          r.Proxy,
		"fastploy-init":           r.Init,
	}
}

// Programs are the runtime's binaries the bundle ships for architecture, by the name of each component: what a Server
// downloads and install step 8 puts in place.
func (b Bundle) Programs(architecture string) map[string]Binary {
	programs := map[string]Binary{}
	for name, component := range b.Runtime.components() {
		if binary, ok := component.Binaries[architecture]; ok {
			programs[name] = binary
		}
	}
	return programs
}

func (b Binary) check(data []byte) error {
	if int64(len(data)) != b.Size || digest(data) != b.SHA256 {
		return ErrChanged
	}
	return nil
}

// Architectures are the ones every shipped component has a binary for.
var Architectures = []string{"amd64", "arm64"}

// Validity is how long a bundle is valid from its issue.
const Validity = 180 * 24 * time.Hour

var (
	sha256Hex = regexp.MustCompile(`^[a-f0-9]{64}$`)
	version   = regexp.MustCompile(`^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
)

// ErrChanged is a bundle whose bytes are not the ones the signed release pins.
var ErrChanged = errors.New("does not match the signed release, so this Server refused it")

// Parse reads bundle.json, when its exact bytes are the ones pin names, and checks every field a Server relies on.
func Parse(data []byte, pin release.BundlePin) (Bundle, error) {
	if digest(data) != pin.SHA256 {
		return Bundle{}, fmt.Errorf("the Server bundle %s %w", pin.Version, ErrChanged)
	}
	var bundle Bundle
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&bundle); err != nil {
		return Bundle{}, fmt.Errorf("the Server bundle cannot be read: %w", err)
	}
	// The version names the bundle's directory in the store, so it is a version and nothing else, such as a path.
	if bundle.Schema != Schema || bundle.Version != pin.Version || !version.MatchString(bundle.Version) {
		return Bundle{}, fmt.Errorf("the Server bundle is schema %d version %q, not schema %d version %q",
			bundle.Schema, bundle.Version, Schema, pin.Version)
	}
	if bundle.IssuedAt.IsZero() || !bundle.ExpiresAt.After(bundle.IssuedAt) ||
		bundle.ExpiresAt.Sub(bundle.IssuedAt) > Validity {
		return Bundle{}, fmt.Errorf("the Server bundle's validity, %s to %s, is not within %s", bundle.IssuedAt,
			bundle.ExpiresAt, Validity)
	}
	if err := checkComponent("fastploy-agent", bundle.Agent, true); err != nil {
		return Bundle{}, err
	}
	runtime := bundle.Runtime.components()
	for _, name := range slices.Sorted(maps.Keys(runtime)) {
		if err := checkComponent(name, runtime[name], false); err != nil {
			return Bundle{}, err
		}
	}
	return bundle, nil
}

// checkComponent refuses a component without a version, or one whose binaries are not exactly one per architecture
// with a SHA-256 and a size. Only a runtime component may have none yet.
func checkComponent(name string, component Component, shipped bool) error {
	if !version.MatchString(component.Version) {
		return fmt.Errorf("the Server bundle's %s has no version", name)
	}
	if len(component.Binaries) == 0 && !shipped {
		return nil
	}
	if !slices.Equal(slices.Sorted(maps.Keys(component.Binaries)), Architectures) {
		return fmt.Errorf("the Server bundle's %s needs one binary for each of %v", name, Architectures)
	}
	for architecture, binary := range component.Binaries {
		if !sha256Hex.MatchString(binary.SHA256) || binary.Size <= 0 {
			return fmt.Errorf("the Server bundle's %s for %s has no SHA-256 or size", name, architecture)
		}
	}
	return nil
}

// ErrExpired is a bundle past its expiry, or one whose expiry cannot be checked because the clock is not
// synchronized: install, repair, role changes and joining refuse it, and a Server already running keeps running.
var ErrExpired = errors.New("the Server bundle cannot be used")

// Usable says whether a Server may install, repair, change role or join with the bundle now. The clock must be
// synchronized, or the check is refused rather than guessed.
func (b Bundle) Usable(now time.Time, clockSynchronized bool) error {
	if !clockSynchronized {
		return fmt.Errorf("%w: this Server's clock is not synchronized, so the bundle's expiry cannot be checked; "+
			"run `timedatectl set-ntp true`", ErrExpired)
	}
	if !now.Before(b.ExpiresAt) {
		return fmt.Errorf("%w: the Server bundle %s expired at %s; update the control plane to a newer release",
			ErrExpired, b.Version, b.ExpiresAt.UTC().Format(time.RFC3339))
	}
	return nil
}

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
