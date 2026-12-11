package runtime

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/fastploy/fastploy/agent/internal/initproc"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

// MaxSealedBytes bounds a sealed bundle as downloaded: its variables, file mounts and registry credential.
const MaxSealedBytes = 16 << 20

var sealedHash = regexp.MustCompile(`^[a-f0-9]{64}$`)

// Artifacts keeps each Deployment's sealed bundle on disk as it arrived, sealed to the Server's key
// (Directory/<hash>.age, 0600), so a reboot with the control plane away still starts every App. A bundle is opened only
// in memory, when a container starts or its image is pulled.
type Artifacts struct {
	Directory string
	// Fetch downloads an artifact, GET /v1/artifacts/<id> signed, at most MaxSealedBytes.
	Fetch func(ctx context.Context, id string) ([]byte, error)
	// Open decrypts what was sealed to the Server's key.
	Open func(sealed []byte) ([]byte, error)
}

// SystemArtifacts is the running Server's directory, without Fetch and Open, which agentrun sets from its identity.
func SystemArtifacts() Artifacts {
	return Artifacts{Directory: "/var/lib/fastploy/artifacts"}
}

func (a *Artifacts) path(hash string) string { return filepath.Join(a.Directory, hash+".age") }

// Has says whether the bundle is on disk.
func (a *Artifacts) Has(hash string) bool {
	_, err := os.Stat(a.path(hash))
	return err == nil
}

// Ensure downloads every bundle of hashes that is not on disk: each must be the bytes its hash names, open with the
// Server's key and hold a bundle the Agent can run, before it is kept.
func (a *Artifacts) Ensure(ctx context.Context, hashes []string) error {
	for _, hash := range hashes {
		if a.Has(hash) {
			continue
		}
		if a.Fetch == nil || a.Open == nil {
			return errors.New("this Agent cannot download sealed bundles")
		}
		sealed, err := a.Fetch(ctx, v1.SealedArtifact(hash))
		if err != nil {
			return fmt.Errorf("the sealed bundle %s could not be downloaded: %w", short(hash), err)
		}
		sum := sha256.Sum256(sealed)
		if hex.EncodeToString(sum[:]) != hash {
			return fmt.Errorf("the sealed bundle %s downloaded is not the one its hash names", short(hash))
		}
		if _, err := a.open(sealed); err != nil {
			return fmt.Errorf("the sealed bundle %s: %w", short(hash), err)
		}
		if err := os.MkdirAll(a.Directory, 0o700); err != nil {
			return err
		}
		if err := statefile.Write(a.path(hash), sealed, 0o600); err != nil {
			return fmt.Errorf("the sealed bundle %s was not kept: %w", short(hash), err)
		}
	}
	return nil
}

// Bundle opens the bundle kept on disk.
func (a *Artifacts) Bundle(hash string) (v1.SealedBundle, error) {
	sealed, err := os.ReadFile(a.path(hash))
	if err != nil {
		return v1.SealedBundle{}, fmt.Errorf("the sealed bundle %s is not on this Server: %w", short(hash), err)
	}
	if a.Open == nil {
		return v1.SealedBundle{}, errors.New("this Agent cannot open sealed bundles")
	}
	return a.open(sealed)
}

func (a *Artifacts) open(sealed []byte) (v1.SealedBundle, error) {
	plain, err := a.Open(sealed)
	if err != nil {
		return v1.SealedBundle{}, err
	}
	var bundle v1.SealedBundle
	if err := v1.Decode(plain, &bundle); err != nil {
		return v1.SealedBundle{}, fmt.Errorf("the bundle cannot be read: %w", err)
	}
	return bundle, ValidateBundle(bundle)
}

// Prune deletes the bundles keep does not name, and the temporary files a crash left.
func (a *Artifacts) Prune(keep map[string]bool) error {
	entries, err := os.ReadDir(a.Directory)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var errs []error
	for _, entry := range entries {
		hash, ok := strings.CutSuffix(entry.Name(), ".age")
		if ok && keep[hash] {
			continue
		}
		if err := os.Remove(filepath.Join(a.Directory, entry.Name())); err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func sealedHashes(document v1.WorkloadsDesired) []string {
	seen := map[string]bool{}
	var hashes []string
	specs := make([]v1.RuntimeSpec, 0, len(document.Replicas)+len(document.CronJobs))
	for _, replica := range document.Replicas {
		specs = append(specs, replica.Spec)
	}
	for _, job := range document.CronJobs {
		specs = append(specs, job.Spec)
	}
	for _, spec := range specs {
		if hash := spec.Sealed; hash != nil && !seen[*hash] {
			seen[*hash] = true
			hashes = append(hashes, *hash)
		}
	}
	return hashes
}

// ValidateBundle refuses a bundle the Agent cannot hand a container: a variable it cannot name or whose value holds
// NUL, a name twice, a file mount whose path is not absolute and clean, is the root or lies under /.fastploy, a path
// twice, a mode beyond 07777, content that is not base64, or a registry credential without its host.
func ValidateBundle(bundle v1.SealedBundle) error {
	names := map[string]bool{}
	for _, variable := range bundle.Variables {
		if !initproc.ValidName(variable.Name) || strings.ContainsRune(variable.Value, 0) {
			return fmt.Errorf("the variable %q cannot be set", variable.Name)
		}
		if names[variable.Name] {
			return fmt.Errorf("the variable %s appears twice", variable.Name)
		}
		names[variable.Name] = true
	}
	paths := map[string]bool{}
	for _, file := range bundle.Files {
		if err := validateFile(file); err != nil {
			return fmt.Errorf("the file mount %q: %w", file.Path, err)
		}
		if paths[file.Path] {
			return fmt.Errorf("the file mount %s appears twice", file.Path)
		}
		paths[file.Path] = true
	}
	if bundle.Registry != nil && bundle.Registry.Host == "" {
		return errors.New("the registry credential names no registry")
	}
	return nil
}

func validateFile(file v1.SealedFile) error {
	if !path.IsAbs(file.Path) || path.Clean(file.Path) != file.Path || file.Path == "/" {
		return errors.New("its path is not absolute and clean")
	}
	if file.Path == "/.fastploy" || strings.HasPrefix(file.Path, "/.fastploy/") {
		return errors.New("/.fastploy is Fastploy's own")
	}
	if file.Mode < 0 || file.Mode > 0o7777 {
		return errors.New("its mode is not permission bits")
	}
	if _, err := base64.StdEncoding.DecodeString(file.Content); err != nil {
		return errors.New("its content is not base64")
	}
	return nil
}

func short(hash string) string {
	if len(hash) > 12 {
		return hash[:12]
	}
	return hash
}
