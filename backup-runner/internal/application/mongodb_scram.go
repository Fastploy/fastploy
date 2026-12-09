// SPDX-License-Identifier: Apache-2.0

package application

import (
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/xdg-go/stringprep"
)

// scramMinIterations is the fewest PBKDF2 iterations the runner accepts from a server, MongoDB's own minimum for
// SCRAM-SHA-256: a server asking for fewer would weaken the proof the runner sends it.
const scramMinIterations = 4096

// scramSHA256 is the client side of one SCRAM-SHA-256 exchange (RFC 5802 and RFC 7677). Its password is the
// SASLprep-prepared one.
type scramSHA256 struct {
	username        string
	password        string
	clientNonce     string
	authMessage     string
	serverSignature []byte
}

// newSCRAMSHA256 starts an exchange with a random nonce of 24 bytes, as MongoDB's drivers use.
func newSCRAMSHA256(username, password string) (*scramSHA256, error) {
	prepared, err := saslPrepPassword(password)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, 24)
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	return &scramSHA256{username: username, password: prepared, clientNonce: base64.StdEncoding.EncodeToString(nonce)}, nil
}

// saslPrepPassword prepares the password with SASLprep (RFC 4013), as MongoDB prepares it when it stores a
// SCRAM-SHA-256 credential, so any password a user sets signs in. The username stays as given: MongoDB's Go driver
// prepares only the password for SCRAM-SHA-256, and so does the server. The error leaves out the character it
// refused, which is part of a secret.
func saslPrepPassword(password string) (string, error) {
	prepared, err := stringprep.SASLprep.Prepare(password)
	if err != nil {
		return "", errors.New("the password has a character SASLprep (RFC 4013) forbids, such as a control character or an unassigned code point, or mixes right-to-left and left-to-right text")
	}
	return prepared, nil
}

// clientFirstBare is the client-first-message without its GS2 header; the authentication message repeats it.
func (s *scramSHA256) clientFirstBare() string {
	username := strings.NewReplacer("=", "=3D", ",", "=2C").Replace(s.username)
	return "n=" + username + ",r=" + s.clientNonce
}

// clientFirst is the message that opens the exchange: no channel binding and no authorization identity.
func (s *scramSHA256) clientFirst() string {
	return "n,," + s.clientFirstBare()
}

// clientFinal answers the server-first-message with the proof that the client knows the password, and keeps the
// signature the server has to send back to prove that it knows it too.
func (s *scramSHA256) clientFinal(serverFirst string) (string, error) {
	attributes, err := scramAttributes(serverFirst)
	if err != nil {
		return "", err
	}
	nonce := attributes["r"]
	if !strings.HasPrefix(nonce, s.clientNonce) || len(nonce) == len(s.clientNonce) {
		return "", errors.New("the server's nonce does not extend the runner's")
	}
	salt, err := base64.StdEncoding.DecodeString(attributes["s"])
	if err != nil || len(salt) == 0 {
		return "", errors.New("the server sent no salt")
	}
	iterations, err := strconv.Atoi(attributes["i"])
	if err != nil || iterations < scramMinIterations {
		return "", fmt.Errorf("the server asked for %q iterations, fewer than %d", attributes["i"], scramMinIterations)
	}
	saltedPassword, err := pbkdf2.Key(sha256.New, s.password, salt, iterations, sha256.Size)
	if err != nil {
		return "", err
	}
	clientKey := scramHMAC(saltedPassword, "Client Key")
	storedKey := sha256.Sum256(clientKey)
	withoutProof := "c=biws,r=" + nonce // biws is the base64 of the GS2 header "n,,"
	s.authMessage = s.clientFirstBare() + "," + serverFirst + "," + withoutProof
	proof := scramHMAC(storedKey[:], s.authMessage)
	for index := range proof {
		proof[index] ^= clientKey[index]
	}
	s.serverSignature = scramHMAC(scramHMAC(saltedPassword, "Server Key"), s.authMessage)
	return withoutProof + ",p=" + base64.StdEncoding.EncodeToString(proof), nil
}

// verifyServerFinal checks the server-final-message's signature, so the runner drops a database only on the server
// that holds the user's credentials.
func (s *scramSHA256) verifyServerFinal(serverFinal string) error {
	if s.serverSignature == nil {
		return errors.New("the server finished the exchange before the runner sent its proof")
	}
	attributes, err := scramAttributes(serverFinal)
	if err != nil {
		return err
	}
	if message, refused := attributes["e"]; refused {
		return fmt.Errorf("the server refused the proof: %s", message)
	}
	signature, err := base64.StdEncoding.DecodeString(attributes["v"])
	if err != nil || !hmac.Equal(signature, s.serverSignature) {
		return errors.New("the server's signature does not match the password")
	}
	return nil
}

// scramAttributes reads a SCRAM message's comma-separated attributes, refusing a mandatory extension (m), which the
// runner does not know.
func scramAttributes(message string) (map[string]string, error) {
	attributes := map[string]string{}
	for _, attribute := range strings.Split(message, ",") {
		name, value, found := strings.Cut(attribute, "=")
		if !found || len(name) != 1 {
			return nil, fmt.Errorf("an unreadable SCRAM message: %q", message)
		}
		if name == "m" {
			return nil, errors.New("the server demands a SCRAM extension")
		}
		attributes[name] = value
	}
	return attributes, nil
}

func scramHMAC(key []byte, message string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(message))
	return mac.Sum(nil)
}
