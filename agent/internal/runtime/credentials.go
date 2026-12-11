package runtime

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// KeptCredentials is the storage credentials document as the Agent keeps it: the revision and the document, each
// key still sealed to the Server.
type KeptCredentials struct {
	Revision string                `json:"revision"`
	Document v1.StorageCredentials `json:"document"`
}

// StorageCredential is one consumer's credential, opened: where it reaches and the key that signs.
type StorageCredential struct {
	Consumer  string
	Subject   string
	Bucket    string
	Endpoint  string
	Region    string
	PathStyle bool
	Prefix    string
	// ExpiresAt is when the key stops working; zero for a bucket's own key.
	ExpiresAt time.Time
	Key       v1.StorageKey
}

// ExpiredCredentialError says which credential expired and why no new one came: the control plane renews each one
// well before it expires, so one that expired means it has not reached this Server since.
type ExpiredCredentialError struct {
	Consumer  string
	Subject   string
	ExpiresAt time.Time
}

func (e *ExpiredCredentialError) Error() string {
	return fmt.Sprintf("%s expired at %s and no new one has arrived: Fastploy's control plane has not reached this "+
		"Server since. It sends a new one once it does.", describeCredential(e.Consumer, e.Subject),
		e.ExpiresAt.UTC().Format(time.RFC3339))
}

func describeCredential(consumer, subject string) string {
	if consumer == v1.StorageConsumerRegistry {
		return "The image registry's storage credential"
	}
	return fmt.Sprintf("The storage credential of the WAL stream of Continuous PostgreSQL policy %s", subject)
}

// Credentials keeps the storage credentials document in Directory/credentials.json, 0600, its keys still sealed, so
// the registry and the WAL streams go on with the control plane away until a credential expires; each consumer
// opens its key when it asks for it.
type Credentials struct {
	Directory string
	// Open decrypts what was sealed to the Server's key.
	Open func(sealed []byte) ([]byte, error)
	// Now is the clock credentials expire by; time.Now when nil.
	Now func() time.Time

	mu sync.Mutex
	// arrived is closed, and replaced, each time a document is kept, so Wait wakes.
	arrived chan struct{}
}

// SystemCredentials is the running Server's.
func SystemCredentials() Credentials {
	return Credentials{Directory: "/var/lib/fastploy/storage"}
}

// Path is the document's file.
func (c *Credentials) Path() string { return filepath.Join(c.Directory, "credentials.json") }

func (c *Credentials) now() time.Time {
	if c.Now == nil {
		return time.Now()
	}
	return c.Now()
}

// Execute is the storage.credentials work: the Agent refuses a document whose keys it cannot open or whose
// credentials it cannot tell apart, keeps the one it accepts, and wakes every consumer waiting for a credential.
func (c *Credentials) Execute(_ context.Context, item v1.Work, payload any) work.Outcome {
	document := *payload.(*v1.StorageCredentials)
	if item.Revision == nil {
		return work.Failed(errors.New("the storage credentials document has no revision"))
	}
	for _, credential := range document.Credentials {
		if _, err := c.open(credential); err != nil {
			return work.Failed(err)
		}
	}
	if err := validateCredentials(document); err != nil {
		return work.Failed(err)
	}
	if document.Registry != nil {
		if _, err := c.openRegistry(*document.Registry); err != nil {
			return work.Failed(err)
		}
	}
	data, err := v1.Encode(KeptCredentials{Revision: *item.Revision, Document: document})
	if err != nil {
		return work.Failed(err)
	}
	if err := os.MkdirAll(c.Directory, 0o700); err != nil {
		return work.Failed(err)
	}
	c.mu.Lock()
	err = statefile.Write(c.Path(), data, 0o600)
	if err == nil && c.arrived != nil {
		close(c.arrived)
		c.arrived = nil
	}
	c.mu.Unlock()
	if err != nil {
		return work.Failed(fmt.Errorf("the storage credentials were not kept: %w", err))
	}
	return work.Outcome{State: v1.ResultSucceeded, Output: fmt.Sprintf(
		"Storage credentials revision %s kept: %d credentials.", *item.Revision, len(document.Credentials))}
}

func validateCredentials(document v1.StorageCredentials) error {
	seen := map[string]bool{}
	for _, credential := range document.Credentials {
		if credential.Consumer != v1.StorageConsumerRegistry && credential.Consumer != v1.StorageConsumerWAL {
			return fmt.Errorf("credential %s is for %q, which no consumer on this Server is", credential.ID,
				credential.Consumer)
		}
		key := credential.Consumer + "/" + credential.Subject
		if seen[key] {
			return fmt.Errorf("two credentials are for %s", key)
		}
		seen[key] = true
		if !strings.HasSuffix(credential.Prefix, "/") || strings.HasPrefix(credential.Prefix, "/") {
			return fmt.Errorf("credential %s reaches %q, which is not a folder of its bucket", credential.ID,
				credential.Prefix)
		}
	}
	if document.Registry != nil && !seen[v1.StorageConsumerRegistry+"/"+RegistrySubject] {
		return errors.New("the document runs the registry on this Server without the registry's storage credential")
	}
	return nil
}

// Credential is the consumer's credential for subject, opened, while it has not expired. One that expired is an
// ExpiredCredentialError, which names it.
func (c *Credentials) Credential(consumer, subject string) (StorageCredential, error) {
	kept, err := c.Load()
	if err != nil {
		return StorageCredential{}, err
	}
	opened, err := c.find(kept, consumer, subject)
	if err != nil {
		return StorageCredential{}, err
	}
	if !opened.ExpiresAt.IsZero() && !c.now().Before(opened.ExpiresAt) {
		return StorageCredential{}, &ExpiredCredentialError{Consumer: consumer, Subject: subject,
			ExpiresAt: opened.ExpiresAt}
	}
	return opened, nil
}

func (c *Credentials) find(kept KeptCredentials, consumer, subject string) (StorageCredential, error) {
	for _, credential := range kept.Document.Credentials {
		if credential.Consumer == consumer && credential.Subject == subject {
			return c.open(credential)
		}
	}
	return StorageCredential{}, fmt.Errorf("this Server holds no storage credential for %s %s", consumer, subject)
}

// RegistrySubject is the subject of the Compute registry's storage credential: a Compute has one registry.
const RegistrySubject = "registry"

// RegistryRun is the Compute's registry as this Server runs it, opened: its image, its key, when the operator last
// asked for it to be set up again (zero for never), and its storage credential, expired or not: the registry keeps
// running on an expired one and says so to every request (agent/internal/registry).
type RegistryRun struct {
	Image        string
	Key          []byte
	RedeployedAt time.Time
	Storage      StorageCredential
}

// Registry is the registry this Server runs, or nil when the kept document runs none here.
func (c *Credentials) Registry() (*RegistryRun, error) {
	kept, err := c.Load()
	if err != nil || kept.Document.Registry == nil {
		return nil, err
	}
	run, err := c.openRegistry(*kept.Document.Registry)
	if err != nil {
		return nil, err
	}
	if run.Storage, err = c.find(kept, v1.StorageConsumerRegistry, RegistrySubject); err != nil {
		return nil, err
	}
	return run, nil
}

// imageByDigest is the only way the registry's image is named: a reference pinned to its SHA-256.
var imageByDigest = regexp.MustCompile(`^[a-z0-9][a-z0-9./:_-]*@sha256:[0-9a-f]{64}$`)

func (c *Credentials) openRegistry(registry v1.ComputeRegistry) (*RegistryRun, error) {
	if !imageByDigest.MatchString(registry.Image) {
		return nil, fmt.Errorf("the registry's image %q is not pinned to a digest", registry.Image)
	}
	run := &RegistryRun{Image: registry.Image}
	if registry.RedeployedAt != nil {
		at, err := time.Parse(time.RFC3339, *registry.RedeployedAt)
		if err != nil {
			return nil, fmt.Errorf("the registry was set up again at %q: %w", *registry.RedeployedAt, err)
		}
		run.RedeployedAt = at
	}
	if c.Open == nil {
		return nil, errors.New("this Agent cannot open what is sealed to it")
	}
	sealed, err := base64.StdEncoding.DecodeString(registry.SealedKey)
	if err != nil {
		return nil, fmt.Errorf("the registry's sealed key is not base64: %w", err)
	}
	if run.Key, err = c.Open(sealed); err != nil {
		return nil, fmt.Errorf("the registry's key cannot be opened with this Server's key: %w", err)
	}
	if len(run.Key) < 32 {
		return nil, errors.New("the registry's key is shorter than 32 bytes")
	}
	return run, nil
}

// Wait is Credential once it is fresh: while the consumer's credential is missing or expired, it waits for the next
// document the control plane sends, as a WAL stream keeps its segments on the Server until it can upload them.
func (c *Credentials) Wait(ctx context.Context, consumer, subject string) (StorageCredential, error) {
	for {
		arrived := c.Arrived()
		credential, err := c.Credential(consumer, subject)
		if err == nil {
			return credential, nil
		}
		select {
		case <-ctx.Done():
			return StorageCredential{}, fmt.Errorf("%w (%w)", ctx.Err(), err)
		case <-arrived:
		}
	}
}

// Arrived closes when the next storage credentials document is kept.
func (c *Credentials) Arrived() <-chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.arrived == nil {
		c.arrived = make(chan struct{})
	}
	return c.arrived
}

// Load is the document on disk, empty before the first one. One it cannot read is statefile.ErrDamaged.
func (c *Credentials) Load() (KeptCredentials, error) {
	c.mu.Lock()
	data, err := os.ReadFile(c.Path())
	c.mu.Unlock()
	if errors.Is(err, fs.ErrNotExist) {
		return KeptCredentials{}, nil
	}
	if err != nil {
		return KeptCredentials{}, err
	}
	var kept KeptCredentials
	if err := v1.Decode(data, &kept); err != nil {
		return KeptCredentials{}, statefile.Damaged(c.Path(), err)
	}
	return kept, nil
}

func (c *Credentials) open(credential v1.StorageCredential) (StorageCredential, error) {
	if c.Open == nil {
		return StorageCredential{}, errors.New("this Agent cannot open what is sealed to it")
	}
	sealed, err := base64.StdEncoding.DecodeString(credential.SealedKey)
	if err != nil {
		return StorageCredential{}, fmt.Errorf("credential %s: the sealed key is not base64: %w", credential.ID, err)
	}
	plain, err := c.Open(sealed)
	if err != nil {
		return StorageCredential{}, fmt.Errorf("credential %s cannot be opened with this Server's key: %w",
			credential.ID, err)
	}
	var key v1.StorageKey
	if err := v1.Decode(plain, &key); err != nil {
		return StorageCredential{}, fmt.Errorf("credential %s holds no storage key: %w", credential.ID, err)
	}
	opened := StorageCredential{Consumer: credential.Consumer, Subject: credential.Subject, Bucket: credential.Bucket,
		Endpoint: credential.Endpoint, Region: credential.Region, PathStyle: credential.PathStyle,
		Prefix: credential.Prefix, Key: key}
	if credential.ExpiresAt != nil {
		if opened.ExpiresAt, err = time.Parse(time.RFC3339, *credential.ExpiresAt); err != nil {
			return StorageCredential{}, fmt.Errorf("credential %s expires at %q: %w", credential.ID,
				*credential.ExpiresAt, err)
		}
	}
	return opened, nil
}
