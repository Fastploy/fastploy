package mesh

import (
	"context"
	"fmt"
	"net"
	"slices"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/wgctrl/wgtypes"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// pingTimeout is how long one echo over wg0 may take; a trial pings again until its time is up.
const pingTimeout = time.Second

// runTrials checks every trial of the document at once and reverts each that fails. It returns the document
// with the reverted trials set back, which is what wg0 then runs, and what was reverted.
func (s System) runTrials(ctx context.Context, document v1.MeshConfig, plan compiled) (v1.MeshConfig, []v1.MeshRevert,
	error) {
	trials := plan.trials
	failed := make([]bool, len(trials))
	var wait sync.WaitGroup
	for index, item := range trials {
		wait.Go(func() { failed[index] = !s.check(ctx, item) })
	}
	wait.Wait()
	if err := ctx.Err(); err != nil {
		return v1.MeshConfig{}, nil, err
	}
	effective := clone(document)
	reverted := []v1.MeshRevert{}
	for index, item := range trials {
		if !failed[index] {
			continue
		}
		if err := s.revert(item, plan.keys[item.via]); err != nil {
			return v1.MeshConfig{}, nil, fmt.Errorf("reverting the trial of %s: %w", item.server, err)
		}
		revertIn(&effective, item)
		reverted = append(reverted, revertOf(item))
	}
	return settled(effective), reverted, nil
}

// check pings the peer's mesh address over wg0 until it answers or the trial's time is up. An endpoint swap holds
// only while wg0 still sends to the endpoint it swapped to: WireGuard moves a peer's endpoint to wherever an
// authenticated packet came from, so an answer that arrived because the peer reached us at the old one does not count.
func (s System) check(ctx context.Context, item trial) bool {
	deadline := s.Now().Add(item.after)
	for {
		remaining := deadline.Sub(s.Now())
		if remaining <= 0 {
			return false
		}
		started := s.Now()
		if _, err := s.Ping(ctx, item.address, min(pingTimeout, remaining)); err == nil && s.holds(item) {
			return true
		}
		if ctx.Err() != nil {
			return false
		}
		// An answer that came too fast to wait for, or a ping refused at once, is tried again a second later.
		if wait := pingTimeout - s.Now().Sub(started); wait > 0 {
			select {
			case <-ctx.Done():
				return false
			case <-time.After(min(wait, deadline.Sub(s.Now()))):
			}
		}
	}
}

func (s System) holds(item trial) bool {
	if !item.swap() {
		return true
	}
	device, err := s.WireGuard.Device(Interface)
	if err != nil {
		return false
	}
	index := slices.IndexFunc(device.Peers, func(peer wgtypes.Peer) bool { return peer.PublicKey == item.key })
	return index >= 0 && device.Peers[index].Endpoint != nil && device.Peers[index].Endpoint.AddrPort() == item.endpoint
}

// revert sets a swapped endpoint back, or moves a peer's addresses back to its hub, in one ConfigureDevice call.
func (s System) revert(item trial, hubKey wgtypes.Key) error {
	if item.swap() {
		return s.WireGuard.ConfigureDevice(Interface, wgtypes.Config{Peers: []wgtypes.PeerConfig{{
			PublicKey: item.key, UpdateOnly: true, Endpoint: net.UDPAddrFromAddrPort(item.previous)}}})
	}
	device, err := s.WireGuard.Device(Interface)
	if err != nil {
		return err
	}
	allowed := map[wgtypes.Key][]net.IPNet{}
	for _, peer := range device.Peers {
		allowed[peer.PublicKey] = peer.AllowedIPs
	}
	hub := append(slices.Clone(allowed[hubKey]), allowed[item.key]...)
	return s.WireGuard.ConfigureDevice(Interface, wgtypes.Config{Peers: []wgtypes.PeerConfig{
		{PublicKey: item.key, UpdateOnly: true, ReplaceAllowedIPs: true, AllowedIPs: []net.IPNet{}},
		{PublicKey: hubKey, UpdateOnly: true, ReplaceAllowedIPs: true, AllowedIPs: hub},
	}})
}

// revertIn sets a reverted trial back in the document wg0 runs: the previous endpoint, or the peer's addresses back on
// its hub, where it stays a probe peer with no addresses, as it was while the move was probed.
func revertIn(document *v1.MeshConfig, item trial) {
	index := slices.IndexFunc(document.Peers, func(peer v1.MeshPeer) bool { return peer.Server == item.server })
	peer := &document.Peers[index]
	if item.swap() {
		endpoint := item.previous.String()
		peer.Endpoint = &endpoint
		return
	}
	hub := slices.IndexFunc(document.Peers, func(other v1.MeshPeer) bool { return other.Server == item.via })
	document.Peers[hub].AllowedIPs = append(document.Peers[hub].AllowedIPs, peer.AllowedIPs...)
	peer.AllowedIPs = []string{}
	peer.Path = PathHub
	peer.Probe = true
}

// settled drops the trial markers: the document wg0 runs has no trial left to check at boot.
func settled(document v1.MeshConfig) v1.MeshConfig {
	for index := range document.Peers {
		document.Peers[index].PreviousEndpoint = nil
		document.Peers[index].RevertAfter = nil
	}
	return document
}

func revertOf(item trial) v1.MeshRevert {
	revert := v1.MeshRevert{Server: item.server, Path: item.path}
	if item.endpoint.IsValid() {
		endpoint := item.endpoint.String()
		revert.Endpoint = &endpoint
	}
	return revert
}

func clone(document v1.MeshConfig) v1.MeshConfig {
	out := document
	out.Self.Forward = slices.Clone(document.Self.Forward)
	out.Peers = make([]v1.MeshPeer, len(document.Peers))
	for index, peer := range document.Peers {
		peer.AllowedIPs = slices.Clone(peer.AllowedIPs)
		out.Peers[index] = peer
	}
	return out
}
