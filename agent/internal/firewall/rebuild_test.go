package firewall

import (
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// eachDamage runs test with each thing a power cut or a failing disk leaves of a state.
func eachDamage(t *testing.T, test func(t *testing.T, host *fakeHost, damaged string)) {
	t.Helper()
	whole := protected(t).files[stateFile]
	for name, damaged := range map[string]string{
		"empty":     "",
		"truncated": whole[:len(whole)/2],
		"garbage":   strings.Repeat("\x00", 512),
		"invalid":   `{"security":{"revision":"r","lockdown":"PARANOID"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			host := protected(t)
			host.files[MeshStateFile] = `{"revision":"4","document":{"self":{"containerSubnet":"10.42.4.0/23",` +
				`"forward":[{"from":"10.42.2.0/23","to":"10.42.6.0/23"}]}}}`
			host.outputs["sshd -T"] = "port 2222\nport 22\npasswordauthentication no\n"
			host.files[stateFile] = damaged
			test(t, host, damaged)
			// Lost reads a file that is only ever replaced whole, so it waits for no lock.
			if slices.Contains(host.unlocked, "write") {
				t.Error("wrote the state without the lock")
			}
		})
	}
}

// lockedDown fails unless the lockdown the Agent builds itself is live: OpenSSH's ports and wg0's open to anyone,
// everything else a Server may publish closed, and the container network as it was.
func lockedDown(t *testing.T, host *fakeHost) {
	t.Helper()
	want := State{
		Network: Network{ContainerSubnet: "10.42.4.0/23",
			Forward: []v1.MeshForward{{From: "10.42.2.0/23", To: "10.42.6.0/23"}}},
		Security: &hostpolicy.Desired{Revision: rebuiltRevision, Lockdown: hostpolicy.LockdownStandard,
			Rules: []hostpolicy.Rule{{Protocol: "udp", PortStart: 51820, PortEnd: 51820},
				{Protocol: "tcp", PortStart: 2222, PortEnd: 2222}, {Protocol: "tcp", PortStart: 22, PortEnd: 22}}}}
	if state := host.state(t); !reflect.DeepEqual(state, want) {
		t.Fatalf("state %+v, security %+v", state, state.Security)
	}
	if host.live != Render(want) {
		t.Fatalf("live:\n%s", host.live)
	}
	if lockdown, err := Check(ctx, host); err != nil || lockdown != hostpolicy.LockdownStandard {
		t.Fatalf("the rebuilt lockdown counts as %q, %v", lockdown, err)
	}
	if !Lost(host) {
		t.Error("the control plane is not told that the Server lost its rules")
	}
}

// A Server whose state was damaged boots with a lockdown of its own, never without one, and keeps the damaged file.
func TestABootWithADamagedStateLoadsALockdownOfItsOwn(t *testing.T) {
	eachDamage(t, func(t *testing.T, host *fakeHost, damaged string) {
		host.live = ""
		if err := Boot(ctx, host); err != nil {
			t.Fatal(err)
		}
		lockedDown(t, host)
		if kept, ok := host.files[damagedFile]; !ok || kept != damaged {
			t.Errorf("kept %q", kept)
		}
		// The control plane's rules take its place.
		if err := ApplySecurity(ctx, host, *standard()); err != nil {
			t.Fatal(err)
		}
		if state := host.state(t); state.Security.Revision != "rev-1" || state.Network.ContainerSubnet != "10.42.4.0/23" {
			t.Errorf("state %+v", state)
		}
		if Lost(host) {
			t.Error("the rules are lost after the control plane sent them")
		}
	})
}

// A state that is gone is rebuilt as well: the boot's unit is there only after an install wrote one.
func TestABootWithoutAStateLoadsALockdownOfItsOwn(t *testing.T) {
	host := installed(t)
	host.live = ""
	delete(host.files, stateFile)
	if err := Boot(ctx, host); err != nil {
		t.Fatal(err)
	}
	// sshd names no port here, so its default is the one that stays open.
	want := []hostpolicy.Rule{{Protocol: "udp", PortStart: 51820, PortEnd: 51820},
		{Protocol: "tcp", PortStart: 22, PortEnd: 22}}
	if state := host.state(t); !slices.Equal(state.Security.Rules, want) || host.live != Render(state) {
		t.Fatalf("state %+v, live:\n%s", state.Security, host.live)
	}
	if _, kept := host.files[damagedFile]; kept || !Lost(host) {
		t.Errorf("a damaged copy: %v, lost: %v", kept, Lost(host))
	}
}

// Rules that are live are the last ones the control plane sent: a state that is damaged while they are loaded is
// rebuilt without loading anything, and a table that is gone too comes back as the lockdown.
func TestTheKeeperRebuildsADamagedStateAndKeepsTheLiveRules(t *testing.T) {
	eachDamage(t, func(t *testing.T, host *fakeHost, damaged string) {
		if _, err := Check(ctx, host); err == nil {
			t.Fatal("a Server whose state is damaged counts as protected")
		}
		if !Lost(host) {
			t.Error("the control plane is not told that the Server lost its rules")
		}
		live, reports := host.live, 0
		keeper := &Keeper{Host: host, Report: func() { reports++ }}
		keeper.keep(ctx)
		if host.live != live || slices.Contains(host.ran, loadTheTable+candidateFile) {
			t.Fatalf("the Keeper replaced the live rules:\n%s", host.live)
		}
		if !Lost(host) || host.files[damagedFile] != damaged {
			t.Errorf("lost: %v, kept %q", Lost(host), host.files[damagedFile])
		}
		host.live = ""
		keeper.keep(ctx)
		lockedDown(t, host)
		if reports != 0 {
			t.Errorf("%d reports for a firewall the Agent repaired", reports)
		}
	})
}

// A repair, a new network and a fence each go on from the rebuilt lockdown.
func TestEveryChangeRebuildsADamagedState(t *testing.T) {
	for name, change := range map[string]func(*fakeHost) error{
		"install": func(h *fakeHost) error { return Install(ctx, h) },
		"network": func(h *fakeHost) error {
			return SetNetwork(ctx, h, Network{ContainerSubnet: "10.42.4.0/23",
				Forward: []v1.MeshForward{{From: "10.42.2.0/23", To: "10.42.6.0/23"}}})
		},
	} {
		t.Run(name, func(t *testing.T) {
			eachDamage(t, func(t *testing.T, host *fakeHost, _ string) {
				host.live = ""
				host.onRun = map[string]func() error{
					"systemctl enable --now " + unitName: func() error { return Boot(ctx, host) }}
				if err := change(host); err != nil {
					t.Fatal(err)
				}
				lockedDown(t, host)
			})
		})
	}
	eachDamage(t, func(t *testing.T, host *fakeHost, _ string) {
		if err := Fence(ctx, host); err != nil {
			t.Fatal(err)
		}
		if state := host.state(t); !state.Fenced || host.live != Render(state) || !Lost(host) {
			t.Fatalf("state %+v", state)
		}
		if err := ApplySecurity(ctx, host, *standard()); err != nil {
			t.Fatal(err)
		}
		if state := host.state(t); !state.Fenced {
			t.Fatal("the control plane's rules lifted the fence")
		}
		if err := Uninstall(ctx, host); err != nil {
			t.Fatal(err)
		}
		if _, left := host.files[damagedFile]; left {
			t.Error("the uninstall left the damaged state")
		}
	})
}

// A mesh document that cannot be read leaves the container network to the mesh's next one, and stops no lockdown.
func TestADamagedMeshDocumentStopsNoLockdown(t *testing.T) {
	for _, mesh := range []string{"", "{", `{"document":{"self":{"containerSubnet":"192.168.0.0/23"}}}`} {
		host := protected(t)
		host.files[stateFile], host.files[MeshStateFile], host.live = "", mesh, ""
		if err := Boot(ctx, host); err != nil {
			t.Fatalf("%q: %v", mesh, err)
		}
		if state := host.state(t); !reflect.DeepEqual(state.Network, Network{}) || host.live != Render(state) {
			t.Fatalf("%q: state %+v", mesh, state)
		}
	}
}
