package identity

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	serverFile      = "server.json"
	enrollPath      = "/v1/enroll"
	maxAnswerBytes  = 64 << 10
	requestDeadline = 30 * time.Second
)

// Server is what this Server is to Fastploy, kept in server.json beside its keys.
type Server struct {
	ServerID   string    `json:"serverId"`
	ComputeID  string    `json:"computeId"`
	AgentsURL  string    `json:"agentsUrl"`
	EnrolledAt time.Time `json:"enrolledAt"`
	// Name is the Server's name in Fastploy, and SetupCode the SHA-256 of the setup code that enrolled it
	// (SetupCodeHash), so a later install can tell its own spent code from a new one it leaves unused.
	Name      string `json:"name,omitempty"`
	SetupCode string `json:"setupCodeSha256,omitempty"`
}

// SetupCodeHash is the hex SHA-256 of a setup code as a person may type it, in capitals and without spaces around it.
func SetupCodeHash(code string) string {
	sum := sha256.Sum256([]byte(strings.ToUpper(strings.TrimSpace(code))))
	return hex.EncodeToString(sum[:])
}

// Client reaches the control plane at agents.<platform domain>, over https only.
type Client struct {
	http *http.Client
	// downloads has connections of its own: over HTTP/2 every request to a host shares one, and a heartbeat's answer
	// would wait behind a large artifact's.
	downloads *http.Client
	agentsURL string
	// host is what signed requests are bound to (RequestHost).
	host string
}

// NewClient is a client for agentsURL. Signed requests are bound to the URL's host, unless signedHost names
// another: development serves the control plane on a loopback address that still binds them to
// agents.<platform domain>.
func NewClient(agentsURL, signedHost string) (*Client, error) {
	if err := requireHTTPS(agentsURL); err != nil {
		return nil, err
	}
	host, err := RequestHost(agentsURL)
	if err != nil {
		return nil, err
	}
	if signedHost != "" {
		host = strings.ToLower(signedHost)
	}
	return &Client{http: newHTTPClient(requestDeadline), downloads: newHTTPClient(0),
		agentsURL: strings.TrimSuffix(agentsURL, "/"), host: host}, nil
}

// newHTTPClient: IPv4 only, so the address Cloudflare reports for the Agent is the one the outside probe may test;
// https only, on every request; no proxy from the environment; no redirects; each request given deadline, or as
// long as its context allows when 0.
func newHTTPClient(deadline time.Duration) *http.Client {
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, _, address string) (net.Conn, error) {
		return dialer.DialContext(ctx, "tcp4", address)
	}
	return &http.Client{
		Transport:     httpsOnly{transport},
		Timeout:       deadline,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// httpsOnly refuses every request that requireHTTPS refuses, before it leaves the machine.
type httpsOnly struct{ next http.RoundTripper }

func (t httpsOnly) RoundTrip(request *http.Request) (*http.Response, error) {
	if err := requireHTTPS(request.URL.String()); err != nil {
		return nil, err
	}
	return t.next.RoundTrip(request)
}

// requireHTTPS refuses a URL that is not https://, except http:// to this machine's loopback address, where
// development and the contract run serve the control plane.
func requireHTTPS(raw string) error {
	parsed, err := url.Parse(raw)
	if err == nil && parsed.Scheme == "https" && parsed.Host != "" {
		return nil
	}
	if err == nil && parsed.Scheme == "http" {
		if ip := net.ParseIP(parsed.Hostname()); ip != nil && ip.IsLoopback() {
			return nil
		}
	}
	return fmt.Errorf("the agents URL %q must be https://", raw)
}

// RefusedError is the control plane's refusal, with the reason it gave.
type RefusedError struct {
	Status int
	Reason string
}

func (e *RefusedError) Error() string {
	return fmt.Sprintf("refused (%d): %s", e.Status, e.Reason)
}

func (c *Client) post(ctx context.Context, target string, body []byte, header http.Header) ([]byte, error) {
	return c.send(ctx, c.http, http.MethodPost, target, body, header, maxAnswerBytes)
}

// send sends a request for target under the agents URL and returns the answer of a 200, or the control plane's
// refusal. An answer longer than limit bytes is an error, never a truncated answer.
func (c *Client) send(ctx context.Context, client *http.Client, method, target string, body []byte, header http.Header,
	limit int64) ([]byte, error) {
	request, err := http.NewRequestWithContext(ctx, method, c.agentsURL+target, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	for name, values := range header {
		request.Header[name] = values
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, fmt.Errorf("reach %s: %w", target, err)
	}
	defer response.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		return nil, &RefusedError{Status: response.StatusCode, Reason: errorReason(answer, response.StatusCode)}
	}
	if int64(len(answer)) > limit {
		return nil, fmt.Errorf("the answer to %s is larger than %d bytes", target, limit)
	}
	return answer, nil
}

func (c *Client) signed(ctx context.Context, client *http.Client, id *Identity, serverID, method, target string,
	body []byte, limit int64) ([]byte, error) {
	authorization, err := id.SignRequest(SignedRequest{Host: c.host, ServerID: serverID, Method: method,
		Target: target, Body: body}, time.Now())
	if err != nil {
		return nil, err
	}
	return c.send(ctx, client, method, target, body, http.Header{"Authorization": {authorization}}, limit)
}

// SignedPost sends a signed request for target, "/v1/…", as serverID, and returns the answer of a 200.
func (c *Client) SignedPost(ctx context.Context, id *Identity, serverID, target string, body []byte) ([]byte, error) {
	return c.signed(ctx, c.http, id, serverID, http.MethodPost, target, body, maxAnswerBytes)
}

// SignedGet asks for target, "/v1/…", as serverID with a signed request, within the client's 30 seconds, and returns
// the answer of a 200, at most limit bytes.
func (c *Client) SignedGet(ctx context.Context, id *Identity, serverID, target string, limit int64) ([]byte, error) {
	return c.signed(ctx, c.http, id, serverID, http.MethodGet, target, nil, limit)
}

// SignedDownload is SignedGet for a large artifact, beside every other request: only ctx bounds how long it takes.
func (c *Client) SignedDownload(ctx context.Context, id *Identity, serverID, target string, limit int64) ([]byte, error) {
	return c.signed(ctx, c.downloads, id, serverID, http.MethodGet, target, nil, limit)
}

// PostWithSetupCode sends body to target under the agents URL with the setup code as its bearer, as the installer
// reports its progress before the Server is enrolled, and returns the answer of a 200. The code is never logged.
func (c *Client) PostWithSetupCode(ctx context.Context, target string, body []byte, setupCode string) ([]byte, error) {
	return c.post(ctx, target, body, http.Header{"Authorization": {"Bearer " + setupCode}})
}

// Enroll registers this Server's public keys and facts with the setup code, and returns the identity the control
// plane gave it, once it has checked the answer. The setup code is sent once, in the body, and never logged.
func (c *Client) Enroll(ctx context.Context, id *Identity, setupCode string, facts v1.Facts) (v1.EnrollAnswer, error) {
	body, err := v1.Encode(v1.EnrollRequest{
		SetupCode:           setupCode,
		IdentityKey:         id.IdentityKey(),
		SealingKey:          id.SealingKey(),
		SealingKeySignature: id.SealingKeySignature(),
		Facts:               facts,
		Proof:               id.EnrollmentProof(setupCode),
	})
	if err != nil {
		return v1.EnrollAnswer{}, err
	}
	answer, err := c.post(ctx, enrollPath, body, nil)
	if err != nil {
		return v1.EnrollAnswer{}, err
	}
	var enrolled v1.EnrollAnswer
	if err := v1.Decode(answer, &enrolled); err != nil {
		return v1.EnrollAnswer{}, fmt.Errorf("the enrollment answer: %w", err)
	}
	if err := CheckEnrollAnswer(enrolled); err != nil {
		return v1.EnrollAnswer{}, fmt.Errorf("the enrollment answer: %w", err)
	}
	return enrolled, nil
}

// CheckEnrollAnswer refuses an answer that names no Server or Compute.
func CheckEnrollAnswer(answer v1.EnrollAnswer) error {
	if answer.ServerID == "" || answer.ComputeID == "" {
		return errors.New("no Server or Compute")
	}
	return nil
}

// SaveServer writes server.json once; like the keys, it is never replaced.
func SaveServer(directory string, server Server) error {
	data, err := json.MarshalIndent(server, "", "  ")
	if err != nil {
		return err
	}
	return writeNew(filepath.Join(directory, serverFile), append(data, '\n'))
}

// LoadServer reads server.json, or returns ErrNoIdentity before enrollment.
func LoadServer(directory string) (Server, error) {
	data, err := readPrivate(filepath.Join(directory, serverFile))
	if err != nil {
		return Server{}, err
	}
	var server Server
	if err := v1.Decode(data, &server); err != nil {
		return Server{}, fmt.Errorf("%s: %w", serverFile, err)
	}
	if server.ServerID == "" {
		return Server{}, errors.New(serverFile + " has no serverId")
	}
	return server, nil
}
