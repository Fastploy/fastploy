package v1

// EnrollRequest is POST /v1/enroll (enroll.request.json). Proof is the identity key's signature over the setup
// code's hash and both public keys, and SealingKeySignature its signature over the sealing key, so the keys
// registered are the keys the installer holds.
type EnrollRequest struct {
	SetupCode           string `json:"setupCode"`
	IdentityKey         string `json:"identityKey"`
	SealingKey          string `json:"sealingKey"`
	SealingKeySignature string `json:"sealingKeySignature"`
	Facts               Facts  `json:"facts"`
	Proof               string `json:"proof"`
}

// EnrollAnswer is the Server's identity (enroll.answer.json). MeshAddress is null until the Compute's mesh is planned
// and BundleVersion until a bundle is published.
type EnrollAnswer struct {
	ServerID      string  `json:"serverId"`
	ComputeID     string  `json:"computeId"`
	Name          string  `json:"name"`
	MeshAddress   *string `json:"meshAddress"`
	BundleVersion *string `json:"bundleVersion"`
}

// ErrorAnswer is every refusal of a protocol 1 endpoint the Agent calls over HTTPS, with a reason a person can read
// (error.json). The reason never says more than the caller may know.
type ErrorAnswer struct {
	Error string `json:"error"`
}

// Progress is one install step's state, sent to POST /v1/progress (progress.json, progress.preflight.json): with the
// setup code before the Server is enrolled, and as a signed request from then on.
type Progress struct {
	Step   string  `json:"step"`
	State  string  `json:"state"`
	Detail *string `json:"detail"`
}

// The install steps, in the order `fastploy-agent install` runs them, and their states.
const (
	StepPreflight = "preflight"
	StepEnroll    = "enroll"
	StepSession   = "session"
	StepPackages  = "packages"
	StepFirewall  = "firewall"
	StepVolumes   = "volumes"
	StepMesh      = "mesh"
	StepRuntime   = "runtime"
	StepNetwork   = "network"
	StepProxy     = "proxy"
	StepChecks    = "checks"
	StepInstalled = "installed"

	ProgressRunning   = "RUNNING"
	ProgressSucceeded = "SUCCEEDED"
	ProgressFailed    = "FAILED"
	ProgressSkipped   = "SKIPPED"
)
