package runtime

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

// BuildAppArmorProfile is the AppArmor profile BuildKit's container runs under where AppArmor restricts unprivileged
// user namespaces, as Ubuntu does since 24.04 (kernel.apparmor_restrict_unprivileged_userns=1): unconfined, as the
// container is otherwise, but allowed the user namespace rootless BuildKit makes. Without it, rootlesskit's child fails
// with "fork/exec /proc/self/exe: permission denied".
const BuildAppArmorProfile = "fastploy-buildkit"

const buildAppArmorPolicy = `abi <abi/4.0>,

profile ` + BuildAppArmorProfile + ` flags=(unconfined) {
  userns,
}
`

// AppArmor loads the build profile into the kernel where a build needs it. Its paths are the running system's unless
// a test sets them.
type AppArmor struct {
	// RestrictPath is the sysctl that restricts unprivileged user namespaces.
	RestrictPath string
	// ProfilesPath lists the loaded profiles; it exists only while AppArmor is enabled.
	ProfilesPath string
	// Parser is apparmor_parser.
	Parser string
	// Cache matches the profile's cache, which --write-cache keeps for the next boot.
	Cache string

	mu sync.Mutex
}

func (a *AppArmor) paths() (restrict, profiles, parser string) {
	restrict, profiles, parser = a.RestrictPath, a.ProfilesPath, a.Parser
	if restrict == "" {
		restrict = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns"
	}
	if profiles == "" {
		profiles = "/sys/kernel/security/apparmor/profiles"
	}
	if parser == "" {
		parser = "apparmor_parser"
	}
	return restrict, profiles, parser
}

// BuildProfile is the profile BuildKit's container runs under: BuildAppArmorProfile, loaded first when it is not, where
// AppArmor restricts unprivileged user namespaces; "" where nothing restricts them, so the container runs unconfined.
func (a *AppArmor) BuildProfile() (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	restrictPath, profilesPath, parser := a.paths()
	restrict, err := os.ReadFile(restrictPath)
	if errors.Is(err, fs.ErrNotExist) || (err == nil && strings.TrimSpace(string(restrict)) == "0") {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("whether AppArmor restricts user namespaces: %w", err)
	}
	loaded, err := os.ReadFile(profilesPath)
	if errors.Is(err, fs.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("AppArmor's profiles: %w", err)
	}
	for _, line := range strings.Split(string(loaded), "\n") {
		if strings.HasPrefix(line, BuildAppArmorProfile+" ") {
			return BuildAppArmorProfile, nil
		}
	}
	command := exec.Command(parser, "--replace", "--write-cache")
	command.Stdin = bytes.NewReader([]byte(buildAppArmorPolicy))
	if output, err := command.CombinedOutput(); err != nil {
		return "", fmt.Errorf("AppArmor restricts user namespaces on this Server, and the build's profile could not be "+
			"loaded with %s: %w: %s", parser, err, strings.TrimSpace(string(output)))
	}
	return BuildAppArmorProfile, nil
}

// Remove unloads the build's profile and deletes its cache, as uninstall does; it does nothing where it is not loaded.
func (a *AppArmor) Remove() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	_, profilesPath, parser := a.paths()
	cache := a.Cache
	if cache == "" {
		cache = "/var/cache/apparmor/*/" + BuildAppArmorProfile
	}
	var failures []error
	cached, err := filepath.Glob(cache)
	failures = append(failures, err)
	for _, path := range cached {
		failures = append(failures, os.Remove(path))
	}
	loaded, err := os.ReadFile(profilesPath)
	if errors.Is(err, fs.ErrNotExist) {
		return errors.Join(failures...)
	}
	if err != nil {
		return errors.Join(append(failures, err)...)
	}
	if !slices.ContainsFunc(strings.Split(string(loaded), "\n"), func(line string) bool {
		return strings.HasPrefix(line, BuildAppArmorProfile+" ")
	}) {
		return errors.Join(failures...)
	}
	command := exec.Command(parser, "--remove")
	command.Stdin = bytes.NewReader([]byte(buildAppArmorPolicy))
	if output, err := command.CombinedOutput(); err != nil {
		failures = append(failures, fmt.Errorf("the build's AppArmor profile could not be removed with %s: %w: %s",
			parser, err, strings.TrimSpace(string(output))))
	}
	return errors.Join(failures...)
}
