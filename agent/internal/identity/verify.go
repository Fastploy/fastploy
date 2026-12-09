package identity

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"filippo.io/age"
)

// ErrBadSignature is every signature that does not verify, whatever the reason, so a caller learns nothing more.
var ErrBadSignature = errors.New("the signature does not verify")

// ParseIdentityKey reads an "ed25519:<base64url>" identity key.
func ParseIdentityKey(identityKey string) (ed25519.PublicKey, error) {
	encoded, ok := strings.CutPrefix(identityKey, identityPrefix)
	if !ok {
		return nil, fmt.Errorf("an identity key starts with %q", identityPrefix)
	}
	key, err := b64.Strict().DecodeString(encoded)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return nil, errors.New("an identity key holds 32 bytes in unpadded base64url")
	}
	if weakPoint(key) {
		return nil, errors.New("an identity key is not a small-order or non-canonical point")
	}
	return ed25519.PublicKey(key), nil
}

// smallOrder are the encodings of the points of order 1, 2, 4 and 8, without the sign bit, as libsodium lists
// them; p, p+1 and p-1 are among them in their non-canonical spelling.
var smallOrder = [][]byte{
	mustHex("0000000000000000000000000000000000000000000000000000000000000000"),
	mustHex("0100000000000000000000000000000000000000000000000000000000000000"),
	mustHex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"),
	mustHex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"),
	mustHex("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"),
	mustHex("edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"),
	mustHex("eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"),
}

func mustHex(text string) []byte {
	decoded, err := hex.DecodeString(text)
	if err != nil {
		panic(err)
	}
	return decoded
}

// weakPoint says whether key is a small-order point, which any signature could verify against, or a y coordinate
// of p or more, which spells a point a second way.
func weakPoint(key []byte) bool {
	y := append([]byte(nil), key...)
	y[31] &= 0x7f
	for _, point := range smallOrder {
		if bytes.Equal(y, point) {
			return true
		}
	}
	// y ≥ p = 2^255 - 19: the first byte at least 0xed and every other byte all ones.
	return y[0] >= 0xed && y[31] == 0x7f && bytes.Count(y[1:31], []byte{0xff}) == 30
}

// Verify checks a base64url signature of message by identityKey.
func Verify(identityKey string, message []byte, signature string) error {
	key, err := ParseIdentityKey(identityKey)
	if err != nil {
		return err
	}
	raw, err := b64.Strict().DecodeString(signature)
	if err != nil || len(raw) != ed25519.SignatureSize || !ed25519.Verify(key, message, raw) {
		return ErrBadSignature
	}
	return nil
}

// VerifySealingKey checks that identityKey vouches for sealingKey, as the control plane does at enrollment.
func VerifySealingKey(identityKey, sealingKey, signature string) error {
	if _, err := age.ParseX25519Recipient(sealingKey); err != nil {
		return fmt.Errorf("a sealing key is an age X25519 recipient: %w", err)
	}
	return Verify(identityKey, SealingKeyMessage(identityKey, sealingKey), signature)
}

// Seal encrypts plaintext to an age X25519 recipient; only the Server holding its sealing key can open it.
func Seal(sealingKey string, plaintext []byte) ([]byte, error) {
	recipient, err := age.ParseX25519Recipient(sealingKey)
	if err != nil {
		return nil, fmt.Errorf("a sealing key is an age X25519 recipient: %w", err)
	}
	var sealed bytes.Buffer
	writer, err := age.Encrypt(&sealed, recipient)
	if err != nil {
		return nil, err
	}
	if _, err := writer.Write(plaintext); err != nil {
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}
	return sealed.Bytes(), nil
}
