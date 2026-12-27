package v1

import (
	"encoding/json"
	"fmt"
	"time"
)

// Work is one item the control plane asks of a Server: POST agent:80/v1/work, and each entry of
// GET /v1/work, signed (work.<kind>.json). Every item has a UUID and is safe to deliver twice. A desired-state
// document carries the revision it describes; an operation carries none.
type Work struct {
	ID       string          `json:"id"`
	Kind     Kind            `json:"kind"`
	Revision *string         `json:"revision"`
	Payload  json.RawMessage `json:"payload"`
	Deadline time.Time       `json:"deadline"`
}

// WorkList is the answer to GET /v1/work, signed: every pending item for this Server (work-list.json).
type WorkList struct {
	Work []Work `json:"work"`
}

// DecodePayload reads the item's payload strictly into the struct of its kind, and refuses an unknown kind or a
// revision where its kind takes none, or none where it takes one. The Agent answers such an item with a FAILED
// result carrying the error, and does nothing else.
func (w Work) DecodePayload() (any, error) {
	spec, ok := kinds[w.Kind]
	if !ok {
		return nil, fmt.Errorf("unknown work kind %q", w.Kind)
	}
	if spec.document != (w.Revision != nil) {
		return nil, fmt.Errorf("work kind %q: revision does not match its kind", w.Kind)
	}
	payload := spec.payload()
	if err := Decode(w.Payload, payload); err != nil {
		return nil, fmt.Errorf("work kind %q: %w", w.Kind, err)
	}
	return payload, nil
}

// Result is POST /v1/results, signed (result.json). The same (workId, state) twice is accepted twice. Data is
// null except for the kinds with a result of their own (ResultData).
type Result struct {
	WorkID  string          `json:"workId"`
	Attempt int             `json:"attempt"`
	State   string          `json:"state"`
	Output  *string         `json:"output"`
	Error   *string         `json:"error"`
	Data    json.RawMessage `json:"data"`
}

// The states a result reports. RESTARTING comes before a reboot, ROLLED_BACK from an update that never confirmed.
const (
	ResultRunning    = "RUNNING"
	ResultSucceeded  = "SUCCEEDED"
	ResultFailed     = "FAILED"
	ResultRestarting = "RESTARTING"
	ResultRolledBack = "ROLLED_BACK"
)

// ResultData returns the struct a result of kind carries in Data, or nil for a kind whose results carry none.
func ResultData(kind Kind) any {
	if spec, ok := kinds[kind]; ok && spec.result != nil {
		return spec.result()
	}
	return nil
}

// SecurityDesiredResult is the data of a security.desired result (result.security.desired.json): whether
// password sign-in was kept on because no account has an SSH key.
type SecurityDesiredResult struct {
	SSHPasswordKept bool `json:"sshPasswordKept"`
}

// MeshProbe announces the outside probe's nonces before the control plane sends them: the Agent reports
// only a datagram carrying one of them, so spoofed probes cannot crowd out the real one.
type MeshProbe struct {
	Nonces []string `json:"nonces"`
}

// MeshConfigResult is the data of a mesh.config result (result.mesh.config.json): the trials the Agent reverted.
type MeshConfigResult struct {
	Reverted []MeshRevert `json:"reverted"`
}

// MeshRevert is one reverted trial: the peer, the path it was moved to, and the endpoint it was tried on (null on
// the side without one).
type MeshRevert struct {
	Server   string  `json:"server"`
	Path     string  `json:"path"`
	Endpoint *string `json:"endpoint"`
}

// SecurityKeyRemovalResult is the data of a security.keyRemoval result (result.security.keyRemoval.json).
type SecurityKeyRemovalResult struct {
	Removed int `json:"removed"`
}

// BundleApply is the desired Server bundle: its version and the signed release that pins it.
type BundleApply struct {
	Version          string `json:"version"`
	Release          string `json:"release"`
	ReleaseSignature string `json:"releaseSignature"`
}

// Cleanup removes Fastploy from the Server: UNINSTALL, then FINALIZE once every other Server is clean.
type Cleanup struct {
	Mode      string `json:"mode"`
	EraseData bool   `json:"eraseData"`
}

// MeshConfig is the mesh document: this Server's wg0 and its peers, revisioned.
type MeshConfig struct {
	Self  MeshSelf   `json:"self"`
	Peers []MeshPeer `json:"peers"`
}

// MeshSelf is this Server's wg0. ContainerSubnet is the network its containers take their addresses from, null until
// the control plane allocated it one; every peer's AllowedIPs carry it. Forward is empty except on a hub: the traffic
// it forwards from wg0 back out of wg0, one direction of one pair of Servers' networks each.
type MeshSelf struct {
	Address         string        `json:"address"`
	ListenPort      int           `json:"listenPort"`
	ContainerSubnet *string       `json:"containerSubnet"`
	Forward         []MeshForward `json:"forward"`
}

// MeshForward lets a hub forward packets from one Server's address or container subnet to another's over wg0.
type MeshForward struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// MeshPeer is one Server of the Compute and the path to it. Path is LAN, DIRECT, HUB or RELAY.
//
//   - LAN and DIRECT make the Server a WireGuard peer with Endpoint (null where the other side initiates) and
//     AllowedIPs; Keepalive is in seconds, set where this Server initiates.
//   - HUB reaches the Server through Via, whose AllowedIPs carry its addresses, so it is no WireGuard peer of its
//     own, unless Probe says a move off the hub is being probed: then it is a peer with no AllowedIPs, with an
//     Endpoint on the side that initiates and none on a public side, which learns it from the first handshake.
//   - RELAY would reach it through a relay, which does not exist yet: it is no peer.
//
// RevertAfter, in seconds, makes the change a trial the Agent checks with a ping over wg0 and reverts on its own: with
// PreviousEndpoint it is an endpoint swap, set back to PreviousEndpoint; with Via on a LAN or DIRECT peer it is a
// move off the hub, whose AllowedIPs go back to Via.
type MeshPeer struct {
	Server           string   `json:"server"`
	PublicKey        string   `json:"publicKey"`
	Path             string   `json:"path"`
	Endpoint         *string  `json:"endpoint"`
	PreviousEndpoint *string  `json:"previousEndpoint"`
	RevertAfter      *int     `json:"revertAfter"`
	Via              *string  `json:"via"`
	Probe            bool     `json:"probe"`
	AllowedIPs       []string `json:"allowedIps"`
	Keepalive        *int     `json:"keepalive"`
}

// ProxyUpgrade has fastploy-proxy take over from the binary of the Server bundle installed, which must be Version:
// the Agent reloads the proxy, which hands every listener to the new binary, and answers SUCCEEDED once
// the proxy that answers its control socket runs the pinned binary; otherwise it puts the previous binary back.
type ProxyUpgrade struct {
	Version string `json:"version"`
}

// Reboot restarts the Server, into Kernel when one is named, falling back to FallbackKernel if it does not come
// back.
type Reboot struct {
	Kernel         *string `json:"kernel"`
	FallbackKernel *string `json:"fallbackKernel"`
}

// RebootResult is the kernel the Server booted, which the Agent after the boot reports: a kernel other than the one
// the item named did not boot there.
type RebootResult struct {
	Kernel string `json:"kernel"`
}

// RegistryGC collects the layers no tagged image of the Compute's registry names any more, on the Server that runs it:
// Distribution's garbage-collect with --delete-untagged, killed after TimeoutSeconds. The control plane
// sends it only while no build runs, and starts none until it ends.
type RegistryGC struct {
	TimeoutSeconds int `json:"timeoutSeconds"`
}

// SecurityDesired is the lockdown and firewall Fastploy wants on the Server. AutomaticUpdates null
// leaves unattended upgrades as they are; Blocking null blocks nothing.
type SecurityDesired struct {
	Lockdown          string         `json:"lockdown"`
	TrustedInterfaces []string       `json:"trustedInterfaces"`
	Rules             []FirewallRule `json:"rules"`
	AutomaticUpdates  *bool          `json:"automaticUpdates"`
	Blocking          *Blocking      `json:"blocking"`
}

// FirewallRule opens a port range to Source, an address or CIDR; an empty Source allows every address.
type FirewallRule struct {
	Protocol  string `json:"protocol"`
	PortStart int    `json:"portStart"`
	PortEnd   int    `json:"portEnd"`
	Source    string `json:"source"`
}

// Blocking drops visitors by address or country. The country ranges are an artifact named by CountryRangesHash.
type Blocking struct {
	Addresses         []string `json:"addresses"`
	Countries         []string `json:"countries"`
	CountryRangesHash string   `json:"countryRangesHash"`
	Exempt            []string `json:"exempt"`
}

// SecurityKeyRemoval removes one SSH key from one account's authorized_keys.
type SecurityKeyRemoval struct {
	Account     string `json:"account"`
	Fingerprint string `json:"fingerprint"`
}

// SecurityOperation is a system update (UPDATE_SECURITY, UPDATE_ALL) or the choice of the next boot's kernel
// (SET_BOOT_KERNEL, with Kernel). Restarts are reboot work.
type SecurityOperation struct {
	Action string  `json:"action"`
	Kernel *string `json:"kernel"`
}

// RuntimeCheck asks whether the Server's containers run: containerd answers, and a container started as
// root drops to an unprivileged user and exits within a minute, as every database image's entrypoint does.
type RuntimeCheck struct{}

// SecurityReportRequest asks for a fresh security report.
type SecurityReportRequest struct{}

// Update is a signed Agent update: Release is the release manifest in base64 and ReleaseSignature Fastploy's Ed25519
// signature over it, both checked before anything is downloaded.
type Update struct {
	Release          string `json:"release"`
	ReleaseSignature string `json:"releaseSignature"`
	Version          string `json:"version"`
	SHA256           string `json:"sha256"`
	Size             int64  `json:"size"`
}

// VolumeCreate makes a volume's image on the volume filesystem: a sparse file of at least SizeBytes with its own XFS.
// Owner owns the new filesystem's root (root's when null); ExtentSizeHintBytes is the image's XFS extent size hint on
// the volume filesystem (the Agent's default when null), which keeps a database's files in few extents. Volume is the
// image's name, the volume's handle. Created again with the same size, it answers the volume it made.
type VolumeCreate struct {
	Volume              string       `json:"volume"`
	SizeBytes           int64        `json:"sizeBytes"`
	Owner               *VolumeOwner `json:"owner"`
	ExtentSizeHintBytes *int64       `json:"extentSizeHintBytes"`
}

// VolumeOwner is the user and group that own a new volume's root directory.
type VolumeOwner struct {
	UID int `json:"uid"`
	GID int `json:"gid"`
}

// VolumeResize grows a volume to at least SizeBytes, online when a container has it mounted. A volume never shrinks:
// a smaller size keeps the current one.
type VolumeResize struct {
	Volume    string `json:"volume"`
	SizeBytes int64  `json:"sizeBytes"`
}

// VolumeDelete removes a volume's image; one still mounted is refused, one that does not exist is already deleted.
type VolumeDelete struct {
	Volume string `json:"volume"`
}

// VolumeQuarantine moves an image the control plane does not know to orphan/, where it is kept and reported, never
// deleted: a control plane restored from an older backup cannot destroy newer data.
type VolumeQuarantine struct {
	Volume string `json:"volume"`
}

// VolumeReturn moves a volume restored on another Server while this one was away to returned/, where it
// is kept for download and never mounted or started; the result carries its image's SHA-256. A mounted volume is
// refused, and asked again once its container stopped.
type VolumeReturn struct {
	Volume string `json:"volume"`
}

// VolumeReturnResult is a returned copy: its image's size and SHA-256, or Found false when the Server holds neither
// the volume nor a returned copy of it.
type VolumeReturnResult struct {
	Found     bool    `json:"found"`
	SizeBytes int64   `json:"sizeBytes"`
	SHA256    *string `json:"sha256"`
}

// VolumeSnapshot copies a volume's image into the snapshot Snapshot: a mounted volume is synced, frozen (a transient
// systemd timer thaws it should the Agent die), cloned with one FICLONE and thawed, then the copy is made durable and
// renamed into place. Asked again for the same snapshot, it answers the snapshot it made. Refused when the volume has
// 10 snapshots or less than 20% of the volume filesystem is free.
type VolumeSnapshot struct {
	Volume   string `json:"volume"`
	Snapshot string `json:"snapshot"`
}

// VolumeSnapshotResult is the data of a volume.snapshot result (result.volume.snapshot.json): the snapshot's size and
// how long writers to the volume waited, from the start of the freeze to the end of the thaw (0 when the volume was
// not mounted).
type VolumeSnapshotResult struct {
	SizeBytes           int64 `json:"sizeBytes"`
	BlockedMicroseconds int64 `json:"blockedMicroseconds"`
}

// VolumeSnapshotDelete removes a snapshot's image; one that does not exist is already deleted, one a task still
// reads is refused.
type VolumeSnapshotDelete struct {
	Snapshot string `json:"snapshot"`
}

// VolumeClone makes the volume Volume, a reflink copy of the snapshot Snapshot of this Server, grown to SizeBytes
// when that is larger. Asked again for the same volume, it answers the volume it made.
type VolumeClone struct {
	Volume    string `json:"volume"`
	Snapshot  string `json:"snapshot"`
	SizeBytes int64  `json:"sizeBytes"`
	// Replaces is the volume the clone takes the place of, whose size is not counted beside the clone's. Sent only to
	// an Agent that names volume.cloneReplaces, so an item for an Agent without it stays one it decodes.
	Replaces string `json:"replaces,omitempty"`
}

// VolumeResult is the data of a volume.create or volume.resize result (result.volume.create.json): the volume's size
// as made, rounded up to a MiB and to XFS's smallest filesystem.
type VolumeResult struct {
	SizeBytes int64 `json:"sizeBytes"`
}

// VolumesCopy copies one volume's image between two Servers over wg0: the sender sends its volume Volume to
// PeerAddress, the receiver's wg0 address and port; the receiver writes its volume Volume, listens on its own wg0
// address at PeerAddress's port and takes one connection from PeerAddress's address with the token. Both get the same
// one-time token, sealed to each Server's own key. Copy names the move's copy on both Servers and across its stages.
type VolumesCopy struct {
	Copy        string `json:"copy"`
	Stage       string `json:"stage"`
	Volume      string `json:"volume"`
	Direction   string `json:"direction"`
	Peer        string `json:"peer"`
	PeerAddress string `json:"peerAddress"`
	SealedToken string `json:"sealedToken"`
	SizeBytes   int64  `json:"sizeBytes"`
	// AppVolume is the control plane's id of the Volume that moves, which the receiver records with the image and
	// reports (MovedVolume). Sent only to an Agent that names volume.copyAppVolume.
	AppVolume string `json:"appVolume,omitempty"`
}

// The directions of a volume copy.
const (
	CopySend    = "send"
	CopyReceive = "receive"
)

// The stages of a volume copy. CopyLive sends the volume while its containers write, again and again what changed
// meanwhile, until little is left; CopyFinal sends what changed since, once nothing mounts the volume, after which the
// received one can be mounted; CopyWhole is both in one, for a volume whose containers are stopped throughout.
const (
	CopyLive  = "live"
	CopyFinal = "final"
	CopyWhole = "whole"
)

// VolumesCopyResult is the data of a volumes.copy result (result.volumes.copy.json), the same on both sides: the
// SHA-256 of what the stage's rounds carried, how many there were, and the bytes of all and of the last.
type VolumesCopyResult struct {
	SHA256    string `json:"sha256"`
	Rounds    int    `json:"rounds"`
	Bytes     int64  `json:"bytes"`
	LastBytes int64  `json:"lastBytes"`
}
