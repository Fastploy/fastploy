package install

import (
	"slices"
	"strings"
	"testing"
)

// An Agent update replaces the binary alone, so the running Agent brings the units of the next boot up to date.
func TestTheAgentKeepsItsBootUnitsAsItWritesThem(t *testing.T) {
	const firewallUnit = "/etc/systemd/system/fastploy-firewall.service"
	const reload = "systemctl daemon-reload"
	server := newTestBed(t).server
	// A Server whose volumes and mesh are not installed yet.
	server.files[firewallUnit] = "[Unit]\n"
	server.ran = nil
	if err := KeepUnits(ctx, server); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(server.files[firewallUnit], "boot firewall\n") || !slices.Contains(server.ran, reload) {
		t.Fatalf("ran %q, the unit is\n%s", server.ran, server.files[firewallUnit])
	}
	for _, unit := range []string{"fastploy-volumes.service", meshUnit} {
		if _, written := server.files["/etc/systemd/system/"+unit]; written {
			t.Fatalf("wrote %s, which no install step has", unit)
		}
	}
	server.ran = nil
	if err := KeepUnits(ctx, server); err != nil || slices.Contains(server.ran, reload) {
		t.Fatalf("units that are current were written again: %q, %v", server.ran, err)
	}
	for _, unit := range []string{"fastploy-volumes.service", meshUnit} {
		path := "/etc/systemd/system/" + unit
		server.files[path] = "[Unit]\n"
		if err := KeepUnits(ctx, server); err != nil || !strings.Contains(server.files[path], "Restart=on-failure\n") {
			t.Fatalf("%s: %v\n%s", unit, err, server.files[path])
		}
	}
}
