package identity

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// The messages the identity key signs, each with its own first line so a signature of one can never be taken for
// another. src/server/compute/agent-identity.utils.ts builds the same bytes, and testdata/vectors/signatures.json holds
// both sides to them.

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// EnrollmentMessage is what the enrollment proof signs: the setup code's hash, as the installer sends the code,
// and both public keys, so the keys registered are the keys the installer holds.
func EnrollmentMessage(setupCode, identityKey, sealingKey string) []byte {
	return []byte("fastploy-enroll-v1\n" + sha256Hex([]byte(setupCode)) + "\n" + identityKey + "\n" + sealingKey)
}

// SealingKeyMessage is what the identity key signs to vouch for the sealing key.
func SealingKeyMessage(identityKey, sealingKey string) []byte {
	return []byte("fastploy-sealing-key-v1\n" + identityKey + "\n" + sealingKey)
}

// SignedRequest is what a signed request is bound to: the agents host it is sent to, the Server it comes from, its
// method, its target under that host exactly as sent ("/v1/…" and the query), and its body.
type SignedRequest struct {
	Host     string
	ServerID string
	Method   string
	Target   string
	Body     []byte
}

// RequestMessage is what a signed request signs. It refuses a target ValidateTarget refuses.
func RequestMessage(request SignedRequest, timestamp int64, nonce string) ([]byte, error) {
	if err := ValidateTarget(request.Target); err != nil {
		return nil, err
	}
	if request.Host == "" || request.ServerID == "" || request.Method == "" {
		return nil, errors.New("a signed request names its host, Server and method")
	}
	return []byte("fastploy-agent-request-v1\n" + request.Host + "\n" + request.ServerID + "\n" + request.Method + "\n" +
		request.Target + "\n" + strconv.FormatInt(timestamp, 10) + "\n" + nonce + "\n" + sha256Hex(request.Body)), nil
}

// SessionMessage is what the session upgrade signs: the gateway's challenge, the Server and its hello.
func SessionMessage(challenge, serverID string, hello []byte) []byte {
	return []byte("fastploy-session-v1\n" + challenge + "\n" + serverID + "\n" + sha256Hex(hello))
}

// pchar and query are the characters a target's segments and query may hold: RFC 3986's unreserved and
// sub-delimiter characters, ":" and "@", and no "%": protocol 1's paths are plain identifiers, so percent-encoding is
// refused rather than accepted in one of its spellings.
const (
	pchar = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~!$&'()*+,;=:@"
	query = pchar + "/?"
)

// ValidateTarget accepts only a request target no URL parser rewrites: it starts with "/", has no empty, "." or ".."
// segment, no "?" with nothing after it, and nothing outside the characters above. The control plane checks the same
// rule on the target it received, so what was signed is what is served.
func ValidateTarget(target string) error {
	path, rawQuery, hasQuery := strings.Cut(target, "?")
	if !strings.HasPrefix(path, "/") {
		return fmt.Errorf("the target %q does not start with /", target)
	}
	if hasQuery && (rawQuery == "" || strings.Trim(rawQuery, query) != "") {
		return fmt.Errorf("the target %q has an empty or invalid query", target)
	}
	for _, segment := range strings.Split(path[1:], "/") {
		if segment == "" || segment == "." || segment == ".." || strings.Trim(segment, pchar) != "" {
			return fmt.Errorf("the target %q has an empty, dot or invalid segment", target)
		}
	}
	return nil
}

// SignedHeader is a signed request's Authorization header, read.
type SignedHeader struct {
	ServerID  string
	Timestamp int64
	Nonce     string
	Signature string
}

// signedHeader is the one form of the header: one space, these four parameters in this order, ts without leading zeros.
var signedHeader = regexp.MustCompile(`^Fastploy-Agent server=([0-9a-f-]{36}),ts=(0|[1-9][0-9]{0,11}),nonce=([A-Za-z0-9_-]{22}),sig=([A-Za-z0-9_-]{86})$`)

// ParseAuthorization reads a signed request's Authorization header, as the control plane does, and refuses any other
// spelling of it.
func ParseAuthorization(header string) (SignedHeader, error) {
	match := signedHeader.FindStringSubmatch(header)
	if match == nil {
		return SignedHeader{}, errors.New("not a signed request header")
	}
	timestamp, err := strconv.ParseInt(match[2], 10, 64)
	if err != nil {
		return SignedHeader{}, err
	}
	return SignedHeader{ServerID: match[1], Timestamp: timestamp, Nonce: match[3], Signature: match[4]}, nil
}

// RequestHost is the host a signed request names for agentsURL: lowercase, with the port only when it is not the
// scheme's default.
func RequestHost(agentsURL string) (string, error) {
	parsed, err := url.Parse(agentsURL)
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" || parsed.User != nil {
		return "", fmt.Errorf("the agents URL %q is not an http(s) URL with a host", agentsURL)
	}
	host, port := strings.ToLower(parsed.Hostname()), parsed.Port()
	if port == "" || (parsed.Scheme == "https" && port == "443") || (parsed.Scheme == "http" && port == "80") {
		return host, nil
	}
	return host + ":" + port, nil
}
