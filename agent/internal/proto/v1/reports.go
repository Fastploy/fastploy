package v1

import "time"

// Recorded is the control plane's answer to a result or a report it took (recorded.json).
type Recorded struct {
	Status string `json:"status"`
}

// FactsReport is POST /v1/reports/facts, signed (report.facts.json), sent when a fact of the hello changes.
type FactsReport = Facts

// StorageReport is POST /v1/reports/storage, signed (report.storage.json).
type StorageReport struct {
	CollectedAt time.Time          `json:"collectedAt"`
	Filesystem  *VolumeFilesystem  `json:"filesystem"`
	Error       *string            `json:"error"`
	Volumes     []VolumeImageUsage `json:"volumes"`
	Orphans     []OrphanImage      `json:"orphans"`
	// Returned are the copies kept in returned/.
	Returned []ReturnedImage `json:"returned"`
	// LeftoverBytes is the full size of the unfinished images the Agent cannot remove yet.
	LeftoverBytes int64 `json:"leftoverBytes"`
}

// VolumeFilesystem is the volume filesystem's state. DirectIO is whether the loop device has direct I/O on, null
// for a named device.
type VolumeFilesystem struct {
	Kind      string `json:"kind"`
	Device    string `json:"device"`
	SizeBytes int64  `json:"sizeBytes"`
	UsedBytes int64  `json:"usedBytes"`
	FreeBytes int64  `json:"freeBytes"`
	Reflink   bool   `json:"reflink"`
	DirectIO  *bool  `json:"directIo"`
}

// VolumeImageUsage is one volume's image: its name (the volume's handle), its size, the bytes it takes on the volume
// filesystem, its snapshots, and whether a container has it mounted now.
type VolumeImageUsage struct {
	ID             string `json:"id"`
	SizeBytes      int64  `json:"sizeBytes"`
	AllocatedBytes int64  `json:"allocatedBytes"`
	Snapshots      int    `json:"snapshots"`
	Mounted        bool   `json:"mounted"`
	// Moved is set for an image a move made here.
	Moved *MovedVolume `json:"moved,omitempty"`
}

// MovedVolume is the control plane's id of the Volume a move brought here, and when its copy was complete: a control
// plane restored to before the move finds the Volume's newest image by it.
type MovedVolume struct {
	AppVolume string    `json:"appVolume"`
	At        time.Time `json:"at"`
}

// OrphanImage is an image the control plane did not know, kept in orphan/ since QuarantinedAt.
type OrphanImage struct {
	ID             string    `json:"id"`
	SizeBytes      int64     `json:"sizeBytes"`
	AllocatedBytes int64     `json:"allocatedBytes"`
	QuarantinedAt  time.Time `json:"quarantinedAt"`
}

// ReturnedImage is a volume restored on another Server while this one was away, kept in returned/ since ReturnedAt,
// with its image's SHA-256.
type ReturnedImage struct {
	ID             string    `json:"id"`
	SizeBytes      int64     `json:"sizeBytes"`
	AllocatedBytes int64     `json:"allocatedBytes"`
	ReturnedAt     time.Time `json:"returnedAt"`
	SHA256         string    `json:"sha256"`
}

// MeshReport is POST /v1/reports/mesh, signed (report.mesh.json): each WireGuard peer's last handshake, traffic and
// round trip over wg0, and the outside probe's nonces the firewall captured since the last report. A trial the Agent
// reverted is in the mesh.config result instead.
type MeshReport struct {
	CollectedAt     time.Time        `json:"collectedAt"`
	AppliedRevision *string          `json:"appliedRevision"`
	Peers           []MeshPeerStatus `json:"peers"`
	Probes          []ProbeReceipt   `json:"probes"`
}

type MeshPeerStatus struct {
	Server          string     `json:"server"`
	PublicKey       string     `json:"publicKey"`
	Endpoint        *string    `json:"endpoint"`
	LastHandshakeAt *time.Time `json:"lastHandshakeAt"`
	RxBytes         int64      `json:"rxBytes"`
	TxBytes         int64      `json:"txBytes"`
	RTTMicros       *int64     `json:"rttMicros"`
}

type ProbeReceipt struct {
	Nonce      string    `json:"nonce"`
	ReceivedAt time.Time `json:"receivedAt"`
}
