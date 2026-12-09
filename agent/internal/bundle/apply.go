package bundle

import (
	"context"
	"fmt"
	"log/slog"
	"runtime/debug"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/release"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const maxBundleBytes = 1 << 20

// Fetch downloads a file of a release with a signed request, `GET /v1/releases/{version}/{file}`, at most limit bytes.
type Fetch func(ctx context.Context, target string, limit int64) ([]byte, error)

// Applier runs bundle.apply: the desired Server bundle, from the signed release that pins it, with the runtime's
// programs it pins for the Server's architecture.
type Applier struct {
	Store Store
	Keys  release.Keys
	Fetch Fetch
	Now   func() time.Time
	// ClockSynchronized says whether the Server's clock is synchronized, without which no expiry is checked.
	ClockSynchronized func(context.Context) bool
	// Architecture is the Server's (runtime.GOARCH), whose binaries the Agent downloads.
	Architecture string
	// Installed runs once the bundle is in place, with the directory that holds its programs: the running Server
	// puts a new containerd in place there when install step 8 put one before, and checks it. When it
	// fails, the bundle installed before goes back in place, and Installed runs again with its directory. Nothing
	// when nil.
	Installed func(ctx context.Context, directory string) error
}

// ReleaseTarget is where a file of a platform release is downloaded from.
func ReleaseTarget(version, file string) string { return "/v1/releases/" + version + "/" + file }

// obtained is the pinned bundle with its bytes and its programs; installed when it is the one the store holds already
// with every program, downloaded when a program had to be. before is the bundle installed before it, if any.
type obtained struct {
	bundle     Bundle
	raw        []byte
	programs   map[string][]byte
	installed  bool
	downloaded bool
	before     *Installed
}

// Execute installs the bundle the item names, unless it is the one installed. A bundle the release does not vouch
// for, one whose bytes changed, and one that expired are refused before anything on the Server changes, so the bundle
// already installed keeps running.
func (a *Applier) Execute(ctx context.Context, _ v1.Work, payload any) work.Outcome {
	// The programs are held in memory while they are checked, tens of MiB: they go back to the system once the item
	// ends rather than over the minutes the runtime's scavenger would take, so the Agent's footprint stays its own.
	defer debug.FreeOSMemory()
	desired := payload.(*v1.BundleApply)
	manifest, _, err := a.Keys.Verify(desired.Release, desired.ReleaseSignature)
	if err != nil {
		return work.Failed(err)
	}
	pin, err := manifest.PinnedBundle(desired.Version)
	if err != nil {
		return work.Failed(err)
	}
	got, err := a.obtain(ctx, manifest.Version, pin)
	if err != nil {
		return work.Failed(err)
	}
	if err := got.bundle.Usable(a.Now(), a.ClockSynchronized(ctx)); err != nil {
		return work.Failed(err)
	}
	if got.programs, got.downloaded, err = a.programs(ctx, manifest.Version, got); err != nil {
		return work.Failed(err)
	}
	if !got.installed || got.downloaded {
		if err := a.Store.Install(got.bundle, got.raw, got.programs); err != nil {
			return work.Failed(fmt.Errorf("the Server bundle %s was not installed: %w", got.bundle.Version, err))
		}
	}
	if a.Installed != nil {
		if err := a.Installed(ctx, a.Store.directory(got.bundle.Version)); err != nil {
			return work.Failed(a.rollBack(ctx, got, err))
		}
	}
	return work.Outcome{State: v1.ResultSucceeded, Output: "Server bundle " + got.bundle.Version + " installed."}
}

// rollBack puts the bundle installed before back, its record and its runtime, once the new bundle's runtime failed,
// and says why with what it restored. A bundle of the same version as the one before ships the same
// programs, so there is nothing else to go back to.
func (a *Applier) rollBack(ctx context.Context, got obtained, cause error) error {
	failed := fmt.Errorf("the Server bundle %s is installed, but its runtime is not: %w", got.bundle.Version, cause)
	before := got.before
	if before == nil || before.Version == got.bundle.Version {
		return failed
	}
	if err := a.Store.Restore(*before); err != nil {
		return fmt.Errorf("%w; the Server bundle %s was not restored: %w", failed, before.Version, err)
	}
	if err := a.Installed(ctx, a.Store.directory(before.Version)); err != nil {
		return fmt.Errorf("%w; the Server bundle %s was restored, but its runtime is not: %w", failed,
			before.Version, err)
	}
	return fmt.Errorf("%w, so the Server bundle %s was restored", failed, before.Version)
}

// programs are the runtime's binaries the bundle pins for the Server's architecture, by name: the ones the store keeps
// for its version when they still match their pins, otherwise downloaded from the release and verified. It says whether one was
// downloaded.
func (a *Applier) programs(ctx context.Context, releaseVersion string, got obtained) (map[string][]byte, bool, error) {
	programs := map[string][]byte{}
	downloaded := false
	for name, binary := range got.bundle.Programs(a.Architecture) {
		if data, err := a.Store.program(got.bundle.Version, name, binary); err == nil {
			programs[name] = data
			continue
		}
		file := name + "-linux-" + a.Architecture
		data, err := a.Fetch(ctx, ReleaseTarget(releaseVersion, file), binary.Size)
		if err != nil {
			return nil, false, fmt.Errorf("the Server bundle's %s was not downloaded: %w", file, err)
		}
		if err := binary.check(data); err != nil {
			return nil, false, fmt.Errorf("the Server bundle's %s %w", file, err)
		}
		programs[name], downloaded = data, true
	}
	return programs, downloaded, nil
}

// obtain reads the pinned bundle: from the store when it is the one installed, otherwise downloaded from the release
// and verified.
func (a *Applier) obtain(ctx context.Context, releaseVersion string, pin release.BundlePin) (obtained, error) {
	installed, err := a.Store.Installed()
	if err != nil {
		return obtained{}, err
	}
	if installed != nil && installed.SHA256 == pin.SHA256 {
		raw, bundle, err := a.Store.read(*installed)
		if err == nil {
			return obtained{bundle: bundle, raw: raw, installed: true, before: installed}, nil
		}
		// A bundle.json that changed on disk is downloaded and verified again.
		slog.Warn("the installed Server bundle is damaged; it is downloaded again", "error", err)
	}
	raw, err := a.Fetch(ctx, ReleaseTarget(releaseVersion, "bundle.json"), maxBundleBytes)
	if err != nil {
		return obtained{}, fmt.Errorf("the Server bundle was not downloaded: %w", err)
	}
	bundle, err := Parse(raw, pin)
	if err != nil {
		return obtained{}, err
	}
	if err := a.notOlder(bundle, installed); err != nil {
		return obtained{}, err
	}
	return obtained{bundle: bundle, raw: raw, before: installed}, nil
}

// notOlder refuses a bundle issued before the installed one, so a replayed older release never brings it back. An
// installed bundle that cannot be read is no reason to refuse.
func (a *Applier) notOlder(bundle Bundle, installed *Installed) error {
	if installed == nil {
		return nil
	}
	_, current, err := a.Store.read(*installed)
	if err != nil || !bundle.IssuedAt.Before(current.IssuedAt) {
		return nil
	}
	return fmt.Errorf("the Server bundle %s issued %s is older than the installed %s issued %s, so this Server refused it",
		bundle.Version, bundle.IssuedAt.UTC().Format(time.RFC3339), current.Version,
		current.IssuedAt.UTC().Format(time.RFC3339))
}
