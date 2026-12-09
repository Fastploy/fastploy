package mesh

import (
	"encoding/json"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// Planner fixes, each as the documents the control plane's planner writes for it (testdata/planned/scenarios, golden
// files of src/server/compute/mesh-planner.service.unit.spec.ts): the Agent takes every one, and wg0 ends up as the fix
// means.

func scenario(t *testing.T, name, server string) (v1.MeshConfig, compiled) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "planned", "scenarios", name, server+".json"))
	if err != nil {
		t.Fatal(err)
	}
	var planned struct {
		Revision string        `json:"revision"`
		Payload  v1.MeshConfig `json:"payload"`
	}
	if err := json.Unmarshal(data, &planned); err != nil {
		t.Fatal(err)
	}
	plan, err := compile(planned.Payload)
	if err != nil {
		t.Fatalf("%s/%s is refused: %v", name, server, err)
	}
	return planned.Payload, plan
}

func peerNamed(document v1.MeshConfig, name string) v1.MeshPeer {
	for _, peer := range document.Peers {
		if peer.Server == name {
			return peer
		}
	}
	return v1.MeshPeer{}
}

func wireGuardPeer(plan compiled, name string) *wanted {
	for _, peer := range plan.peers {
		if peer.server == name {
			return &peer
		}
	}
	return nil
}

func TestEveryScenarioOfThePlannerIsOneTheAgentTakes(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("testdata", "planned", "scenarios", "*", "*.json"))
	if err != nil || len(files) < 20 {
		t.Fatalf("%d scenario documents: %v", len(files), err)
	}
	for _, file := range files {
		name, server := filepath.Base(filepath.Dir(file)), filepath.Base(file[:len(file)-len(".json")])
		document, _ := scenario(t, name, server)
		for _, peer := range document.Peers {
			// No document names its own Server, or the peer itself, as the hub, and no trial runs without its hub.
			if peer.Via != nil && (*peer.Via == peer.Server || peerNamed(document, *peer.Via).Server == "") {
				t.Errorf("%s/%s: peer %s goes via %s", name, server, peer.Server, *peer.Via)
			}
			if peer.RevertAfter != nil && peer.PreviousEndpoint == nil && peer.Via == nil {
				t.Errorf("%s/%s: peer %s has a trial with nothing to revert to", name, server, peer.Server)
			}
		}
	}
}

// HUB → DIRECT is probed from the public side too, where the probe peer has no endpoint.
func TestAProbeTowardAPublicServerIsAPeerOnBothSides(t *testing.T) {
	_, public := scenario(t, "hub-to-direct-probe", "pub")
	_, nat := scenario(t, "hub-to-direct-probe", "nat")
	onPublic, onNAT := wireGuardPeer(public, "nat"), wireGuardPeer(nat, "pub")
	if onPublic == nil || onPublic.endpoint.IsValid() || len(onPublic.allowedIPs) != 0 {
		t.Fatalf("the public side's probe peer %+v", onPublic)
	}
	if onNAT == nil || onNAT.endpoint.String() != "198.51.100.6:51820" || onNAT.keepalive == 0 || len(onNAT.allowedIPs) != 0 {
		t.Fatalf("the NAT side's probe peer %+v", onNAT)
	}
}

// While the hub changes, both hubs forward the pair and traffic still goes via the old one; once the new hub
// applied its forwarding, traffic goes via it and the old hub forwards nothing.
func TestAHubChangeForwardsOnTheNewHubBeforeAnyTrafficMoves(t *testing.T) {
	pair := []v1.MeshForward{{From: "10.192.37.4/32", To: "10.192.37.5/32"}, {From: "10.192.37.5/32", To: "10.192.37.4/32"}}
	forwards := func(document v1.MeshConfig) bool {
		return slices.Contains(document.Self.Forward, pair[0]) && slices.Contains(document.Self.Forward, pair[1])
	}
	oldHub, _ := scenario(t, "hub-change-pending", "hub")
	next, _ := scenario(t, "hub-change-pending", "next")
	n1, _ := scenario(t, "hub-change-pending", "n1")
	if !forwards(oldHub) || !forwards(next) || *peerNamed(n1, "n2").Via != "hub" {
		t.Fatalf("pending: old hub %v, next %v, n1 → n2 via %v", oldHub.Self.Forward, next.Self.Forward, peerNamed(n1, "n2").Via)
	}
	oldHub, _ = scenario(t, "hub-change-done", "hub")
	n1, plan := scenario(t, "hub-change-done", "n1")
	if len(oldHub.Self.Forward) != 0 || *peerNamed(n1, "n2").Via != "next" {
		t.Fatalf("done: old hub %v, n1 → n2 via %v", oldHub.Self.Forward, peerNamed(n1, "n2").Via)
	}
	if peer := wireGuardPeer(plan, "next"); peer == nil || !slices.ContainsFunc(peer.allowedIPs, func(p netip.Prefix) bool {
		return p.String() == "10.192.37.5/32"
	}) {
		t.Fatalf("n1 does not route n2 through the new hub: %+v", peer)
	}
}

// One carrier swaps at a time; the other keeps its proven endpoint until the first swap held.
func TestASwapRunsOneCarrierAtATime(t *testing.T) {
	_, first := scenario(t, "swap-first-carrier", "pub-a")
	_, waiting := scenario(t, "swap-first-carrier", "pub-b")
	if len(first.trials) != 1 || first.trials[0].endpoint.String() != "10.0.0.6:51820" || len(waiting.trials) != 0 ||
		wireGuardPeer(waiting, "pub-a").endpoint.String() != "198.51.100.5:51820" {
		t.Fatalf("first carrier: trials %+v and %+v", first.trials, waiting.trials)
	}
	_, done := scenario(t, "swap-second-carrier", "pub-a")
	_, second := scenario(t, "swap-second-carrier", "pub-b")
	if len(done.trials) != 0 || wireGuardPeer(done, "pub-b").endpoint.String() != "10.0.0.6:51820" ||
		len(second.trials) != 1 || second.trials[0].previous.String() != "198.51.100.5:51820" {
		t.Fatalf("second carrier: trials %+v and %+v", done.trials, second.trials)
	}
}

// A hub lost during a move off it finishes on the LAN at once, with no trial left pointing at a hub.
func TestAMoveWhoseHubIsLostFinishesWithoutATrial(t *testing.T) {
	for _, server := range []string{"lan-a", "lan-b"} {
		_, plan := scenario(t, "hub-lost-move", server)
		if len(plan.trials) != 0 || len(plan.peers) != 1 || !plan.peers[0].endpoint.IsValid() {
			t.Fatalf("%s: trials %+v, peers %+v", server, plan.trials, plan.peers)
		}
	}
}

// A LAN path both sides reported dead falls back to the hub: no longer a WireGuard peer, forwarded by the hub.
func TestADeadLANFallsBackToTheHub(t *testing.T) {
	_, lanA := scenario(t, "stale-fallback", "lan-a")
	hub, _ := scenario(t, "stale-fallback", "hub")
	if wireGuardPeer(lanA, "lan-b") != nil || !slices.Contains(hub.Self.Forward, v1.MeshForward{From: "10.192.37.2/32", To: "10.192.37.3/32"}) {
		t.Fatalf("lan-a peers %+v, hub forwards %v", lanA.peers, hub.Self.Forward)
	}
}

// A pair whose handshakes are fresh keeps its DIRECT path though neither side is public any more: both stay
// WireGuard peers, kept alive, on the endpoints WireGuard learned.
func TestALivePairIsNotDroppedToRelay(t *testing.T) {
	for _, server := range [][2]string{{"was-public", "nat"}, {"nat", "was-public"}} {
		_, plan := scenario(t, "relay-kept-alive", server[0])
		peer := wireGuardPeer(plan, server[1])
		if peer == nil || peer.keepalive == 0 || len(peer.allowedIPs) != 1 {
			t.Fatalf("%s's peer %s: %+v", server[0], server[1], peer)
		}
	}
}

// One side of a DIRECT pair rebooted and reported before the other retried: the pair keeps DIRECT, both sides WireGuard
// peers, the NAT side still sending to the public one.
func TestARebootedSideKeepsItsDirectPath(t *testing.T) {
	_, public := scenario(t, "reboot-kept-direct", "pub")
	_, nat := scenario(t, "reboot-kept-direct", "nat")
	onPublic, onNAT := wireGuardPeer(public, "nat"), wireGuardPeer(nat, "pub")
	if onPublic == nil || onPublic.endpoint.IsValid() || onPublic.keepalive == 0 {
		t.Fatalf("pub's peer nat %+v", onPublic)
	}
	if onNAT == nil || onNAT.endpoint.String() != "198.51.100.5:51820" || onNAT.keepalive == 0 {
		t.Fatalf("nat's peer pub %+v", onNAT)
	}
}

// A hub handover that timed out restarts toward another candidate: alt forwards the pair, the unconfirmed next hub does
// not, and traffic stays with the old hub, which still forwards it.
func TestATimedOutHandoverRestartsRatherThanSettle(t *testing.T) {
	pair := v1.MeshForward{From: "10.192.37.4/32", To: "10.192.37.5/32"}
	alt, _ := scenario(t, "hub-handover-restarted", "alt")
	next, _ := scenario(t, "hub-handover-restarted", "next")
	oldHub, _ := scenario(t, "hub-handover-restarted", "hub")
	n1, _ := scenario(t, "hub-handover-restarted", "n1")
	if !slices.Contains(alt.Self.Forward, pair) || slices.Contains(next.Self.Forward, pair) ||
		!slices.Contains(oldHub.Self.Forward, pair) || *peerNamed(n1, "n2").Via != "hub" {
		t.Fatalf("alt %v, next %v, hub %v, n1 → n2 via %v", alt.Self.Forward, next.Self.Forward, oldHub.Self.Forward,
			peerNamed(n1, "n2").Via)
	}
}
