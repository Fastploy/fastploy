package v1

// Hello opens every session: the Agent's protocol range, its build, the Server's keys, what it can do and the
// facts of its host. The Agent sends it base64url-encoded in the X-Fastploy-Hello header of the session upgrade,
// at most 16 KiB, and signs its SHA-256 (hello.json).
type Hello struct {
	Protocol     int          `json:"protocol"`
	MinProtocol  int          `json:"minProtocol"`
	Agent        AgentBuild   `json:"agent"`
	Server       ServerKeys   `json:"server"`
	Capabilities []Capability `json:"capabilities"`
	Facts        Facts        `json:"facts"`
	// LostDocuments are the kinds of the documents the Server applied and can no longer read, such as after a disk
	// error: the control plane sends each again at once.
	LostDocuments []Kind `json:"lostDocuments"`
}

// AgentBuild is the running Agent's version and commit, and the Server bundle it installed, null before the
// bundle is applied.
type AgentBuild struct {
	Version string  `json:"version"`
	Commit  string  `json:"commit"`
	Bundle  *string `json:"bundle"`
}

// ServerKeys are the Server's ID and the public halves of its keys, in these formats: "ed25519:<base64url>" for the
// identity key and an age X25519 recipient ("age1…") for the sealing key.
type ServerKeys struct {
	ID          string `json:"id"`
	IdentityKey string `json:"identityKey"`
	SealingKey  string `json:"sealingKey"`
}

// Facts describe the Server's host. The hello carries them, enrollment carries them, and the facts report
// sends them again when they change.
type Facts struct {
	Hostname    string         `json:"hostname"`
	OS          OSFacts        `json:"os"`
	Arch        string         `json:"arch"`
	CPUs        int            `json:"cpus"`
	MemoryBytes int64          `json:"memoryBytes"`
	Addresses   AddressFacts   `json:"addresses"`
	VolumeFs    *VolumeFsFacts `json:"volumeFs"`
	Mesh        *MeshFacts     `json:"mesh"`
	Runtime     *RuntimeFacts  `json:"runtime"`
	Clock       ClockFacts     `json:"clock"`
}

type OSFacts struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	Kernel  string `json:"kernel"`
	BootID  string `json:"bootId"`
}

// AddressFacts are the addresses the Server reports for itself. The control plane never probes them: the outside
// probe uses the address Cloudflare saw.
type AddressFacts struct {
	LAN        []string `json:"lan"`
	PublicIPv4 *string  `json:"publicIpv4"`
}

// VolumeFsFacts describe the volume filesystem, null before install step 6. Error is set when
// fastploy-volumes.service failed at boot.
type VolumeFsFacts struct {
	Kind      string  `json:"kind"`
	SizeBytes int64   `json:"sizeBytes"`
	FreeBytes int64   `json:"freeBytes"`
	Reflink   bool    `json:"reflink"`
	Error     *string `json:"error"`
}

// MeshFacts are null before wg0 exists.
type MeshFacts struct {
	PublicKey       string  `json:"publicKey"`
	ListenPort      int     `json:"listenPort"`
	AppliedRevision *string `json:"appliedRevision"`
}

// RuntimeFacts are Fastploy's containerd: null before install step 8 made its socket, else its version and whether it
// answers. A containerd that does not answer keeps the version it last answered with, empty before the first answer.
type RuntimeFacts struct {
	ContainerdVersion string `json:"containerdVersion"`
	Healthy           bool   `json:"healthy"`
}

type ClockFacts struct {
	Synchronized bool `json:"synchronized"`
}
