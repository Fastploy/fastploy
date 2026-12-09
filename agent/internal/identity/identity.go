// Package identity holds a Server's keys: an Ed25519 identity key that signs its enrollment, its
// requests and its sessions, and an X25519 sealing key that secrets such as registry credentials are sealed to with
// age. Both are generated on the Server and never leave it; only their public halves are sent.
package identity

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"io"
	"strconv"
	"time"

	"filippo.io/age"
)

const (
	// DefaultDirectory is where the Agent keeps its keys and its server.json.
	DefaultDirectory = "/var/lib/fastploy/identity"
	signingKeyFile   = "ed25519.key"
	sealingKeyFile   = "x25519.key"
	identityPrefix   = "ed25519:"
	// AuthorizationScheme names a signed request in the Authorization header.
	AuthorizationScheme = "Fastploy-Agent"
)

var b64 = base64.RawURLEncoding

// Identity is a Server's two private keys. It never prints them: String and GoString name its identity key.
type Identity struct {
	signing ed25519.PrivateKey
	sealing *age.X25519Identity
}

// Generate makes a new pair of keys from the operating system's random source.
func Generate() (*Identity, error) {
	_, signing, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate the identity key: %w", err)
	}
	sealing, err := age.GenerateX25519Identity()
	if err != nil {
		return nil, fmt.Errorf("generate the sealing key: %w", err)
	}
	return &Identity{signing: signing, sealing: sealing}, nil
}

// IdentityKey is the public identity key, "ed25519:<base64url>".
func (id *Identity) IdentityKey() string {
	return identityPrefix + b64.EncodeToString(id.signing.Public().(ed25519.PublicKey))
}

// SealingKey is the public sealing key as an age recipient, "age1…".
func (id *Identity) SealingKey() string {
	return id.sealing.Recipient().String()
}

func (id *Identity) String() string   { return "identity " + id.IdentityKey() }
func (id *Identity) GoString() string { return id.String() }

func (id *Identity) sign(message []byte) string {
	return b64.EncodeToString(ed25519.Sign(id.signing, message))
}

// EnrollmentProof signs the setup code, exactly as it is sent, together with both public keys.
func (id *Identity) EnrollmentProof(setupCode string) string {
	return id.sign(EnrollmentMessage(setupCode, id.IdentityKey(), id.SealingKey()))
}

// SealingKeySignature vouches for the sealing key with the identity key.
func (id *Identity) SealingKeySignature() string {
	return id.sign(SealingKeyMessage(id.IdentityKey(), id.SealingKey()))
}

// SessionSignature signs the gateway's challenge for a session upgrade carrying hello.
func (id *Identity) SessionSignature(challenge, serverID string, hello []byte) string {
	return id.sign(SessionMessage(challenge, serverID, hello))
}

// SignRequest returns the Authorization header of a signed request at now, with a fresh random nonce.
func (id *Identity) SignRequest(request SignedRequest, now time.Time) (string, error) {
	random := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, random); err != nil {
		return "", fmt.Errorf("read a nonce: %w", err)
	}
	return id.signRequestWith(request, now.Unix(), b64.EncodeToString(random))
}

func (id *Identity) signRequestWith(request SignedRequest, timestamp int64, nonce string) (string, error) {
	message, err := RequestMessage(request, timestamp, nonce)
	if err != nil {
		return "", err
	}
	return AuthorizationScheme + " server=" + request.ServerID + ",ts=" + strconv.FormatInt(timestamp, 10) +
		",nonce=" + nonce + ",sig=" + id.sign(message), nil
}

// Open decrypts what was sealed to this Server's sealing key.
func (id *Identity) Open(sealed []byte) ([]byte, error) {
	reader, err := age.Decrypt(bytes.NewReader(sealed), id.sealing)
	if err != nil {
		return nil, fmt.Errorf("open the sealed secret: %w", err)
	}
	return io.ReadAll(reader)
}
