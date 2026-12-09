// Package release checks a signed platform release: release.json, Fastploy's Ed25519 signature over it, the Agent
// binaries it lists and the Server bundle it pins. The Agent reads nothing of a release, its binary or its bundle,
// before the signature verifies.
package release

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strconv"
)

// publicKeys are the Ed25519 public keys, in standard base64, whose signature on a platform release this Agent
// trusts. Only the Release workflow holds the private key, in the RELEASE_SIGNING_KEY secret; the control plane never
// does, so a compromised control plane cannot make a Server install a binary or a bundle Fastploy did not release.
// tools/release-signing.test.mjs holds every file that embeds them to the same list.
var publicKeys = []string{
	"bUPl3sHdoOQ+N1E5U05o+x0Gv3RbriNUUFtWvpIks9M=",
}

// drillPublicKey is set only by a drill's build (`-ldflags -X …/release.drillPublicKey=<base64>`), so a test
// bed can sign releases of test builds without Fastploy's key. The release build never sets it.
var drillPublicKey string

// ErrUntrusted ends every message about a release the release key does not vouch for: such work fails at once and is
// never retried.
var ErrUntrusted = errors.New("so this Server refused it")

// Keys are the public keys a release must be signed with.
type Keys []ed25519.PublicKey

// Trusted is the keys this build trusts.
func Trusted() Keys {
	var keys Keys
	for _, encoded := range append(publicKeys, drillPublicKey) {
		key, err := base64.StdEncoding.DecodeString(encoded)
		if err == nil && len(key) == ed25519.PublicKeySize {
			keys = append(keys, key)
		}
	}
	return keys
}

// Artifact is a binary the release lists, by its file name (`fastploy-agent-linux-amd64`).
type Artifact struct {
	Component    string `json:"component"`
	Architecture string `json:"architecture"`
	Version      string `json:"version"`
	SHA256       string `json:"sha256"`
	Size         int64  `json:"size"`
}

// BundlePin is the Server bundle a release pins: bundle.json's version and the SHA-256 of its exact bytes.
type BundlePin struct {
	Version string `json:"version"`
	SHA256  string `json:"sha256"`
}

// Manifest is what a Server reads of release.json.
type Manifest struct {
	Version   string              `json:"version"`
	Artifacts map[string]Artifact `json:"artifacts"`
	Bundle    *BundlePin          `json:"bundle"`
}

var (
	sha256Hex       = regexp.MustCompile(`^[a-f0-9]{64}$`)
	platformVersion = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
)

// Verify checks that one of keys signed the manifest, both in standard base64 as a work item carries them, and reads
// it. It returns the manifest's exact bytes too, which a Server may keep.
func (keys Keys) Verify(encodedManifest, encodedSignature string) (Manifest, []byte, error) {
	manifest, manifestErr := base64.StdEncoding.DecodeString(encodedManifest)
	signature, signatureErr := base64.StdEncoding.DecodeString(encodedSignature)
	if encodedManifest == "" || encodedSignature == "" || manifestErr != nil || signatureErr != nil {
		return Manifest{}, nil, fmt.Errorf("the release is not signed with Fastploy's release key, %w", ErrUntrusted)
	}
	if !keys.signed(manifest, signature) {
		return Manifest{}, nil, fmt.Errorf("the release signature does not match Fastploy's release key, %w", ErrUntrusted)
	}
	var release Manifest
	if json.Unmarshal(manifest, &release) != nil || !platformVersion.MatchString(release.Version) {
		return Manifest{}, nil, fmt.Errorf("the signed release cannot be read, %w", ErrUntrusted)
	}
	return release, manifest, nil
}

func (keys Keys) signed(manifest, signature []byte) bool {
	for _, key := range keys {
		if ed25519.Verify(key, manifest, signature) {
			return true
		}
	}
	return false
}

// AgentFile is the file name of the Agent binary for an architecture in a release.
func AgentFile(architecture string) string { return "fastploy-agent-linux-" + architecture }

// Agent is the Agent binary the release lists for architecture, when it is exactly the version, SHA-256 and size a
// work item names; otherwise the release does not vouch for that binary.
func (m Manifest) Agent(architecture, version, sha256 string, size int64) (Artifact, error) {
	artifact, ok := m.Artifacts[AgentFile(architecture)]
	if !ok || artifact.Architecture != architecture || artifact.Version != version || artifact.SHA256 != sha256 ||
		artifact.Size != size || !sha256Hex.MatchString(sha256) || size <= 0 {
		return Artifact{}, fmt.Errorf("the signed release does not list this Agent %s for %s, %w", version,
			architecture, ErrUntrusted)
	}
	return artifact, nil
}

// PinnedBundle is the bundle the release pins, when it is the version a work item names: a version like the
// release's own, since it names a directory on the Server.
func (m Manifest) PinnedBundle(version string) (BundlePin, error) {
	if m.Bundle == nil || m.Bundle.Version != version || !platformVersion.MatchString(version) ||
		!sha256Hex.MatchString(m.Bundle.SHA256) {
		return BundlePin{}, fmt.Errorf("the signed release does not pin the Server bundle %s, %w", version, ErrUntrusted)
	}
	return *m.Bundle, nil
}

var numericVersion = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)`)

// Compare orders two versions by their numeric major, minor and patch: -1, 0 or 1. ok is false when either is not a
// version, such as a development build's "dev".
func Compare(a, b string) (order int, ok bool) {
	left, right := numericVersion.FindStringSubmatch(a), numericVersion.FindStringSubmatch(b)
	if left == nil || right == nil {
		return 0, false
	}
	for index := 1; index <= 3; index++ {
		x, _ := strconv.Atoi(left[index])
		y, _ := strconv.Atoi(right[index])
		if x != y {
			if x < y {
				return -1, true
			}
			return 1, true
		}
	}
	return 0, true
}
