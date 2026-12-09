package v1

// Challenge is the gateway's answer to GET /v1/challenge: base64url(expiry ‖ random ‖ HMAC), valid 60 seconds
// (challenge.json).
type Challenge struct {
	Challenge string `json:"challenge"`
}

// Welcome is what the Agent hears when its session opens (welcome.json). Desired names the revisions the control
// plane wants on the Server, so the Agent knows at once whether work is pending.
type Welcome struct {
	Protocol  int              `json:"protocol"`
	SessionID string           `json:"sessionId"`
	Desired   DesiredRevisions `json:"desired"`
}

type DesiredRevisions struct {
	SecurityRevision *string `json:"securityRevision"`
	MeshRevision     *string `json:"meshRevision"`
	BundleVersion    *string `json:"bundleVersion"`
}

// Refusal is the answer instead of a session (refusal.json), with the protocol range the control plane serves.
type Refusal struct {
	Refused  string        `json:"refused"`
	Protocol ProtocolRange `json:"protocol"`
}

// The reasons a session is refused.
const (
	RefusedRevoked  = "revoked"
	RefusedFenced   = "fenced"
	RefusedProtocol = "protocol"
)

type ProtocolRange struct {
	Min int `json:"min"`
	Max int `json:"max"`
}
