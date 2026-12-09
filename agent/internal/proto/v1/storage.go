package v1

// StorageCredentials is the storage credentials document: every credential of the Compute's object storage this Server
// uses, revisioned per Server (work.storage.credentials.json). The Agent keeps the last one on disk with each key still
// sealed, so its consumers go on with the control plane away until a credential expires, and the control plane renews
// each one well before. Registry is set on the one Server that runs the Compute's registry, which also holds the
// REGISTRY credential; null on every other Server.
type StorageCredentials struct {
	Credentials []StorageCredential `json:"credentials"`
	Registry    *ComputeRegistry    `json:"registry"`
}

// ComputeRegistry is the Compute's registry as this Server runs it: the Distribution image by digest, the registry key
// every credential is signed with (sealed to this Server, age, base64), and when the operator last asked for it to be
// set up again (RFC 3339, nil for never), which replaces its container.
type ComputeRegistry struct {
	Image        string  `json:"image"`
	SealedKey    string  `json:"sealedKey"`
	RedeployedAt *string `json:"redeployedAt"`
}

// StorageCredential is one consumer's credential: the Compute's registry, or the WAL stream of one database, whose
// Continuous PostgreSQL policy Subject names. It reaches Prefix of Bucket only, as far as the bucket allows. ExpiresAt
// (RFC 3339) is when it stops working, nil for a bucket's own key; SealedKey is a StorageKey sealed to this Server
// (age, base64).
type StorageCredential struct {
	ID        string  `json:"id"`
	Consumer  string  `json:"consumer"`
	Subject   string  `json:"subject"`
	Bucket    string  `json:"bucket"`
	Endpoint  string  `json:"endpoint"`
	Region    string  `json:"region"`
	PathStyle bool    `json:"pathStyle"`
	Prefix    string  `json:"prefix"`
	ExpiresAt *string `json:"expiresAt"`
	SealedKey string  `json:"sealedKey"`
}

// The consumers of a Compute's storage.
const (
	StorageConsumerRegistry = "REGISTRY"
	StorageConsumerWAL      = "WAL"
)

// StorageKey is what a StorageCredential's sealed key holds (storage-key.json): what an S3 client signs with.
// SessionToken is nil for a bucket's own key.
type StorageKey struct {
	AccessKeyID     string  `json:"accessKeyId"`
	SecretAccessKey string  `json:"secretAccessKey"`
	SessionToken    *string `json:"sessionToken"`
}
