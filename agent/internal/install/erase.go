package install

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"

	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
)

// Erase is what `uninstall --erase-data` removes once every step was undone: whatever Fastploy still left on the
// Server that no step owns, such as state a document wrote after its step was undone, a container's mount, or the
// nftables table of an older install. Nothing outside these directories and tables is touched.
type Erase struct {
	// Directories are Fastploy's own, removed with everything in them: its state, configuration, runtime state and
	// programs.
	Directories []string
	// Tables are the nftables tables Fastploy makes, as "family name".
	Tables []string
	// Mounts lists the Server's mounts, /proc/self/mounts.
	Mounts string
}

// SystemErase is the running Server's.
func SystemErase() Erase {
	return Erase{
		Directories: []string{"/var/lib/fastploy", "/etc/fastploy", "/run/fastploy", "/run/fastploy-proxy",
			"/var/lib/fastploy-proxy", "/usr/local/lib/fastploy", "/opt/fastploy"},
		Tables: []string{"inet fastploy", "inet fastploy_access", "ip fastploy_vip", "ip fastploy_policy",
			"ip fastploy_ports"},
		Mounts: "/proc/self/mounts",
	}
}

// eraseLeftovers unmounts whatever is still mounted in Fastploy's directories, deletes its nftables tables and removes
// the directories. With KeepAgent, the Agent's identity and its own directory stay, for FINALIZE to remove. A mount
// already gone is not a failure: the lazy unmount of a mount point takes the mounts below it along.
func (r *installation) eraseLeftovers(ctx context.Context) error {
	var failures []error
	if mounts, err := r.Host.ReadFile(r.Erase.Mounts); err == nil {
		for _, target := range fpruntime.MountsUnder(string(mounts), r.Erase.Directories...) {
			if _, err := r.Host.Run(ctx, "umount", "-l", target); err != nil && !strings.Contains(err.Error(), "not mounted") {
				failures = append(failures, fmt.Errorf("unmount %s: %w", target, err))
			}
		}
	}
	for _, table := range r.Erase.Tables {
		// destroy, unlike delete, succeeds when the table is not there.
		if _, err := r.Host.Run(ctx, "nft", append([]string{"destroy", "table"}, strings.Fields(table)...)...); err != nil {
			failures = append(failures, fmt.Errorf("nftables table %s: %w", table, err))
		}
	}
	for _, directory := range r.Erase.Directories {
		failures = append(failures, r.removeDirectory(ctx, directory))
	}
	return errors.Join(failures...)
}

// removeDirectory removes directory and everything in it, or, with KeepAgent, everything in it but the Agent's own.
func (r *installation) removeDirectory(ctx context.Context, directory string) error {
	kept := []string{r.Paths.Identity, r.Paths.Agent}
	holdsAgent := slices.ContainsFunc(kept, func(path string) bool { return filepath.Dir(path) == directory })
	if !r.KeepAgent || !holdsAgent {
		_, err := r.Host.Run(ctx, "rm", "-rf", "--one-file-system", directory)
		return err
	}
	var failures []error
	for _, pattern := range []string{"*", ".[!.]*"} {
		entries, err := r.Host.Glob(filepath.Join(directory, pattern))
		failures = append(failures, err)
		for _, entry := range entries {
			if slices.Contains(kept, entry) {
				continue
			}
			_, err := r.Host.Run(ctx, "rm", "-rf", "--one-file-system", entry)
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}
