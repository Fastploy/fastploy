package install

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"slices"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// KeepUnits rewrites the firewall's, the volume filesystem's and the mesh's units where they differ from what this
// Agent writes: an Agent update replaces only the binary, and the next boot must run the units that go with it. A unit
// no install step has written is left out. None is restarted: each has done its work for this boot.
func KeepUnits(ctx context.Context, host hostpolicy.Host) error {
	mesh := &installation{Config: Config{Paths: SystemPaths()}}
	units := firewall.UnitFiles()
	maps.Copy(units, volumes.System().UnitFiles())
	units[mesh.meshUnitPath()] = mesh.meshUnitContent()
	changed := false
	for _, path := range slices.Sorted(maps.Keys(units)) {
		current, err := host.ReadFile(path)
		if errors.Is(err, fs.ErrNotExist) || (err == nil && string(current) == units[path]) {
			continue
		}
		if err != nil {
			return fmt.Errorf("%s: %w", path, err)
		}
		if err := host.WriteFile(path, []byte(units[path]), 0o644); err != nil {
			return err
		}
		changed = true
	}
	if !changed {
		return nil
	}
	_, err := host.Run(ctx, "systemctl", "daemon-reload")
	return err
}
