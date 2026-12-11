package mesh

import (
	"errors"
	"os"
	"strings"
	"testing"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	"github.com/fastploy/fastploy/agent/internal/firewall"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

// damages are what a power cut or a failing disk leaves of a file.
var damages = map[string]string{"empty": "", "truncated": `{"revision":"sha256:1","docum`,
	"garbage": strings.Repeat("\x00", 64)}

func damage(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// A damaged mesh document keeps neither wg0 nor the Agent from starting: wg0 comes up without peers, the hello and
// the reports go out as before the first document, and the control plane's next one applies.
func TestADamagedDocumentLeavesWg0WithoutPeersUntilTheNextOne(t *testing.T) {
	for name, content := range damages {
		t.Run(name, func(t *testing.T) {
			m, wireGuard, _ := testSystem(t, everyone)
			if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
				t.Fatal(err)
			}
			damage(t, m.Paths.State, content)
			if _, err := LoadState(m.Paths); !errors.Is(err, statefile.ErrDamaged) {
				t.Fatalf("loaded a damaged document: %v", err)
			}
			wireGuard.device = nil
			if err := m.Boot(ctx); err != nil {
				t.Fatal(err)
			}
			if device, err := wireGuard.Device(Interface); err != nil || len(device.Peers) != 0 {
				t.Fatalf("booted %+v, %v", device, err)
			}
			facts, err := m.Facts()
			if err != nil || facts == nil || facts.PublicKey == "" || facts.AppliedRevision != nil {
				t.Fatalf("facts %+v, %v", facts, err)
			}
			if _, err := m.Report(ctx, nil); err != nil {
				t.Fatal(err)
			}
			if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
				t.Fatal(err)
			}
			if state, err := LoadState(m.Paths); err != nil || state.Revision != "sha256:1" {
				t.Fatalf("after the control plane sent it again: %+v, %v", state, err)
			}
		})
	}
}

// A damaged key comes back from the wg0 that runs it, and is replaced only when none does: the hello then names the
// new one. Until then the hello goes out without the mesh's facts.
func TestADamagedKeyComesBackFromWg0OrIsReplaced(t *testing.T) {
	for name, content := range damages {
		t.Run(name, func(t *testing.T) {
			m, wireGuard, _ := testSystem(t, everyone)
			if err := m.Boot(ctx); err != nil {
				t.Fatal(err)
			}
			key, err := LoadKey(m.Paths)
			if err != nil {
				t.Fatal(err)
			}
			damage(t, m.Paths.Key, content)
			if facts, err := m.Facts(); err != nil || facts != nil {
				t.Fatalf("facts %+v, %v", facts, err)
			}
			if _, err := m.Apply(ctx, "sha256:1", document()); err != nil {
				t.Fatal(err)
			}
			if again, err := LoadKey(m.Paths); err != nil || again != key {
				t.Fatalf("wg0's key did not come back: %v", err)
			}
			damage(t, m.Paths.Key, content)
			wireGuard.device = nil
			if err := m.Boot(ctx); err != nil {
				t.Fatal(err)
			}
			replaced, err := LoadKey(m.Paths)
			if err != nil || replaced == key || replaced == (wgtypes.Key{}) {
				t.Fatalf("key %v, %v", replaced == key, err)
			}
			if device, _ := wireGuard.Device(Interface); device.PrivateKey != replaced {
				t.Error("wg0 does not run the key on disk")
			}
			if facts, err := m.Facts(); err != nil || facts.PublicKey != replaced.PublicKey().String() {
				t.Fatalf("facts %+v, %v", facts, err)
			}
		})
	}
}

// The firewall takes the container network of a Server that lost its rules from this file.
func TestTheFirewallReadsTheMeshDocumentWhereItIs(t *testing.T) {
	if path := SystemPaths().State; path != firewall.MeshStateFile {
		t.Fatalf("the mesh keeps its document in %s, the firewall reads %s", path, firewall.MeshStateFile)
	}
}
