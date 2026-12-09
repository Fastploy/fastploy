package gateway

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"time"
)

// A session challenge: base64url of expiry (8 bytes, big-endian unix seconds) ‖ random (16 bytes) ‖ HMAC-SHA256 with
// the gateway key over "fastploy-challenge-v1" ‖ expiry ‖ random. It is stateless, so every gateway sharing the key
// verifies every other's. The API records its random part, so each one opens at most one session.
const (
	challengeLifetime = 60 * time.Second
	// challengeSkew is how far ahead another gateway's clock may run: its challenges expire up to this much later
	// than this gateway's own would.
	challengeSkew   = 30 * time.Second
	challengeLabel  = "fastploy-challenge-v1"
	challengeRandom = 16
	challengeBytes  = 8 + challengeRandom + sha256.Size
)

var (
	b64 = base64.RawURLEncoding
	// errChallenge is every challenge refused, whatever the reason, so a caller learns nothing more.
	errChallenge = errors.New("the challenge is invalid or expired")
)

// issueChallenge makes a challenge valid for 60 seconds from now.
func issueChallenge(key []byte, now time.Time) (string, error) {
	random := make([]byte, challengeRandom)
	if _, err := io.ReadFull(rand.Reader, random); err != nil {
		return "", err
	}
	return challengeWith(key, now.Add(challengeLifetime).Unix(), random), nil
}

func challengeWith(key []byte, expiry int64, random []byte) string {
	head := binary.BigEndian.AppendUint64(nil, uint64(expiry))
	head = append(head, random...)
	return b64.EncodeToString(append(head, challengeMAC(key, head)...))
}

func challengeMAC(key, head []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(challengeLabel))
	mac.Write(head)
	return mac.Sum(nil)
}

// verifyChallenge accepts only a challenge this key made, spelled the one canonical way, that has not expired at
// now and expires no later than its 60 seconds, give or take another gateway's clock, after it.
func verifyChallenge(key []byte, challenge string, now time.Time) error {
	raw, err := b64.Strict().DecodeString(challenge)
	if err != nil || len(raw) != challengeBytes {
		return errChallenge
	}
	head, mac := raw[:8+challengeRandom], raw[8+challengeRandom:]
	if !hmac.Equal(mac, challengeMAC(key, head)) {
		return errChallenge
	}
	expiry := int64(binary.BigEndian.Uint64(head[:8]))
	if expiry < now.Unix() || expiry > now.Add(challengeLifetime+challengeSkew).Unix() {
		return errChallenge
	}
	return nil
}
