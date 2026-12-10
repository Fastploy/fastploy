package registry

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	// ContainerID names the registry's container in Fastploy's containerd; it carries no Replica label, so the
	// workloads' reconciler leaves it alone.
	ContainerID = "fastploy-registry"
	// Port is where the proxy listens on the Server's wg0 address.
	Port = 5000
	// labelConfig is the SHA-256 of what the container was made from: another replaces it.
	labelConfig = "fastploy.com/registry-config"
	labelSystem = "fastploy.com/system"
	// uid is the user Distribution runs as, who owns its socket's directory.
	uid = 1000
	// mountConfig and mountSocket are where the container sees its configuration and its socket's directory.
	mountConfig = "/fastploy"
	mountSocket = "/socket"
	socketName  = "registry.sock"
	// syncEvery is how often the registry is held to the kept document.
	syncEvery = 5 * time.Second
)

// Containers is what the registry needs of Fastploy's containerd (fpruntime.Containerd).
type Containers interface {
	Pull(ctx context.Context, image string, credential *v1.RegistryCredential) error
	Get(ctx context.Context, id string) (fpruntime.Container, error)
	Create(ctx context.Context, create fpruntime.Create) error
	Start(ctx context.Context, id string) (fpruntime.Started, error)
	Remove(ctx context.Context, id string) error
	Exec(ctx context.Context, id string, process fpruntime.ExecProcess) (fpruntime.Process, error)
}

// Registry runs the Compute's registry on this Server while the kept storage credentials document says so:
// its container, its configuration and storage credential in tmpfs, and the proxy on wg0. When the document
// stops naming this Server, as after the control plane moved the registry, all of it goes.
type Registry struct {
	Containers  Containers
	Credentials *fpruntime.Credentials
	// Directory holds the configuration and the socket, on tmpfs (/run/fastploy/registry).
	Directory string
	// Address is where the proxy listens: the Server's wg0 address and Port.
	Address func() (string, error)
	// Listen opens the proxy's socket; net.Listen when nil.
	Listen func(network, address string) (net.Listener, error)
	// Now is the clock; time.Now when nil.
	Now func() time.Time
	// Finish ends a handed-over collection's item (work.Runner.Finish).
	Finish func(id string, outcome work.Outcome) error

	mu       sync.Mutex
	listener *http.Server
	// credential is the storage credential written for the container, so a renewed one is written once.
	credential []byte
}

// SystemRegistry is the running Server's.
func SystemRegistry(containers Containers, credentials *fpruntime.Credentials) *Registry {
	return &Registry{Containers: containers, Credentials: credentials, Directory: "/run/fastploy/registry",
		Address: wg0Address}
}

func wg0Address() (string, error) {
	link, err := net.InterfaceByName("wg0")
	if err != nil {
		return "", err
	}
	addresses, err := link.Addrs()
	if err != nil {
		return "", err
	}
	for _, address := range addresses {
		if network, ok := address.(*net.IPNet); ok && network.IP.To4() != nil {
			return net.JoinHostPort(network.IP.String(), fmt.Sprint(Port)), nil
		}
	}
	return "", errors.New("wg0 has no IPv4 address")
}

func (r *Registry) now() time.Time {
	if r.Now == nil {
		return time.Now()
	}
	return r.Now()
}

// Run holds the registry to the kept document until ctx ends, then closes the proxy; the container keeps running, as
// every container outlives the Agent.
func (r *Registry) Run(ctx context.Context) {
	ticker := time.NewTicker(syncEvery)
	defer ticker.Stop()
	defer r.closeListener()
	for {
		if err := r.Sync(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("the Compute's registry", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Sync makes the registry what the kept document says once: running with its configuration and credential, or gone.
func (r *Registry) Sync(ctx context.Context) error {
	run, err := r.Credentials.Registry()
	if err != nil {
		return err
	}
	if run == nil {
		return r.stop(ctx)
	}
	if err := r.writeFiles(run); err != nil {
		return err
	}
	if err := r.ensureContainer(ctx, run); err != nil {
		return err
	}
	return r.ensureListener()
}

func (r *Registry) configDirectory() string { return filepath.Join(r.Directory, "config") }
func (r *Registry) socketDirectory() string { return filepath.Join(r.Directory, "socket") }

// writeFiles writes Distribution's configuration and the storage credential its AWS SDK reads through
// credential_process each time the last one nears its expiry, so a renewed credential needs no restart.
func (r *Registry) writeFiles(run *fpruntime.RegistryRun) error {
	if err := os.MkdirAll(r.configDirectory(), 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(r.socketDirectory(), 0o700); err != nil {
		return err
	}
	if err := os.Chown(r.socketDirectory(), uid, uid); err != nil && !errors.Is(err, os.ErrPermission) {
		return err
	}
	files := map[string][]byte{"config.yml": []byte(Configuration(run.Storage)),
		"aws-config": []byte("[default]\ncredential_process = cat " + mountConfig + "/credential.json\n")}
	for name, content := range files {
		if err := writeIfChanged(filepath.Join(r.configDirectory(), name), content, 0o444); err != nil {
			return err
		}
	}
	credential, err := credentialProcess(run.Storage)
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if bytes.Equal(credential, r.credential) {
		return nil
	}
	path := filepath.Join(r.configDirectory(), "credential.json")
	if err := writeAtomic(path, credential, 0o400); err != nil {
		return err
	}
	if err := os.Chown(path, uid, uid); err != nil && !errors.Is(err, os.ErrPermission) {
		return err
	}
	r.credential = credential
	return nil
}

// Configuration is Distribution's configuration: the Compute's image storage under the credential's prefix, layers
// always through the registry (never a redirect to the bucket, whose credential only this Server holds), deletes for
// garbage collection, and HTTP on a Unix socket only the Agent reaches. Location headers are relative, so the proxy's
// address is the one clients keep using.
func Configuration(storage fpruntime.StorageCredential) string {
	root := "/" + strings.TrimSuffix(storage.Prefix, "/")
	return fmt.Sprintf(`version: 0.1
log:
  fields:
    service: registry
storage:
  s3:
    region: %s
    regionendpoint: %s
    bucket: %s
    secure: %t
    forcepathstyle: %t
    rootdirectory: %s
  redirect:
    disable: true
  delete:
    enabled: true
  maintenance:
    uploadpurging:
      enabled: true
      age: 10h
      interval: 24h
      dryrun: false
    readonly:
      enabled: false
http:
  net: unix
  addr: %s/%s
  relativeurls: true
  headers:
    X-Content-Type-Options: [nosniff]
`, quote(storage.Region), quote(storage.Endpoint), quote(storage.Bucket),
		strings.HasPrefix(storage.Endpoint, "https://"), storage.PathStyle, quote(root),
		mountSocket, socketName)
}

// quote is a YAML scalar of value: a JSON string is one.
func quote(value string) string {
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

// credentialProcess is the AWS SDK's credential_process answer for the credential: its Expiration makes the SDK ask
// again before it expires.
func credentialProcess(storage fpruntime.StorageCredential) ([]byte, error) {
	answer := map[string]any{"Version": 1, "AccessKeyId": storage.Key.AccessKeyID,
		"SecretAccessKey": storage.Key.SecretAccessKey}
	if storage.Key.SessionToken != nil {
		answer["SessionToken"] = *storage.Key.SessionToken
	}
	if !storage.ExpiresAt.IsZero() {
		answer["Expiration"] = storage.ExpiresAt.UTC().Format(time.RFC3339)
	}
	return json.Marshal(answer)
}

// configHash names what the container is made from: its image, its configuration, an operator's redeploy and, for a
// bucket's own key, which never expires and so is never asked for again, the key's ID.
func configHash(run *fpruntime.RegistryRun) string {
	sum := sha256.New()
	fmt.Fprintf(sum, "%s\n%s\n%s\n", run.Image, Configuration(run.Storage), run.RedeployedAt.UTC().Format(time.RFC3339))
	if run.Storage.ExpiresAt.IsZero() {
		fmt.Fprintf(sum, "%s\n", run.Storage.Key.AccessKeyID)
	}
	return hex.EncodeToString(sum.Sum(nil))
}

// ensureContainer makes the container when it is missing or was made from another configuration, and starts it when
// it is not running: Distribution keeps nothing on the Server, so a new container serves the same images.
func (r *Registry) ensureContainer(ctx context.Context, run *fpruntime.RegistryRun) error {
	hash := configHash(run)
	container, err := r.Containers.Get(ctx, ContainerID)
	if err != nil && !errors.Is(err, fpruntime.ErrNotFound) {
		return err
	}
	if err == nil && container.Labels[labelConfig] != hash {
		if err := r.Containers.Remove(ctx, ContainerID); err != nil {
			return err
		}
		err = fpruntime.ErrNotFound
	}
	if errors.Is(err, fpruntime.ErrNotFound) {
		if err := r.create(ctx, run, hash); err != nil {
			return err
		}
	} else if container.Task == fpruntime.TaskRunning {
		return nil
	}
	if _, err := r.Containers.Start(ctx, ContainerID); err != nil {
		return fmt.Errorf("the registry's container did not start: %w", err)
	}
	return nil
}

func (r *Registry) create(ctx context.Context, run *fpruntime.RegistryRun, hash string) error {
	if err := r.Containers.Pull(ctx, run.Image, nil); err != nil {
		return fmt.Errorf("the registry's image %s could not be pulled: %w", run.Image, err)
	}
	args := []string{mountConfig + "/config.yml"}
	return r.Containers.Create(ctx, fpruntime.Create{
		ID: ContainerID,
		Spec: v1.RuntimeSpec{Image: run.Image, Args: &args, User: &v1.ContainerUser{UID: uid, GID: uid},
			GracePeriodSeconds: 30},
		Priority: v1.PriorityProduction,
		Labels:   map[string]string{labelSystem: "registry", labelConfig: hash, fpruntime.LabelNetwork: fpruntime.NetworkHost},
		Mounts: []fpruntime.Mount{
			{Source: r.configDirectory(), Destination: mountConfig},
			{Source: r.socketDirectory(), Destination: mountSocket, Volume: true},
		},
		HostNetwork: true,
		Env: []string{"AWS_CONFIG_FILE=" + mountConfig + "/aws-config", "AWS_SDK_LOAD_CONFIG=1",
			"AWS_SHARED_CREDENTIALS_FILE=/dev/null", "AWS_EC2_METADATA_DISABLED=true"},
	})
}

// Upstream reaches Distribution on its socket.
func (r *Registry) Upstream() http.RoundTripper {
	socket := filepath.Join(r.socketDirectory(), socketName)
	return &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 5 * time.Minute,
	}
}

// Proxy is the auth proxy in front of this Server's registry.
func (r *Registry) Proxy() *Proxy {
	return &Proxy{Key: r.Key, Unavailable: r.unavailable, Upstream: r.Upstream(), Now: r.Now}
}

// Key is the registry's key while this Server runs it.
func (r *Registry) Key() ([]byte, error) {
	run, err := r.Credentials.Registry()
	if err != nil {
		return nil, err
	}
	if run == nil {
		return nil, errNotHere
	}
	return run.Key, nil
}

// unavailable is the storage credential's expiry, in the sentence that names it (fpruntime.ExpiredCredentialError).
func (r *Registry) unavailable() error {
	_, err := r.Credentials.Credential(v1.StorageConsumerRegistry, fpruntime.RegistrySubject)
	var expired *fpruntime.ExpiredCredentialError
	if errors.As(err, &expired) {
		return expired
	}
	return nil
}

func (r *Registry) ensureListener() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.listener != nil {
		return nil
	}
	address, err := r.Address()
	if err != nil {
		return fmt.Errorf("the registry's address on wg0: %w", err)
	}
	listen := r.Listen
	if listen == nil {
		listen = net.Listen
	}
	listener, err := listen("tcp", address)
	if err != nil {
		return err
	}
	server := &http.Server{Handler: r.Proxy().Pulls(), ReadHeaderTimeout: 30 * time.Second}
	r.listener = server
	go func() {
		if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			slog.Warn("the registry's proxy stopped", "error", err)
		}
	}()
	return nil
}

func (r *Registry) closeListener() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.listener != nil {
		_ = r.listener.Close()
		r.listener = nil
	}
}

// stop removes what a registry this Server no longer runs left: the proxy, the container and the files.
func (r *Registry) stop(ctx context.Context) error {
	r.closeListener()
	if err := r.Containers.Remove(ctx, ContainerID); err != nil {
		return err
	}
	r.mu.Lock()
	r.credential = nil
	r.mu.Unlock()
	return os.RemoveAll(r.Directory)
}

func writeIfChanged(path string, content []byte, mode os.FileMode) error {
	if current, err := os.ReadFile(path); err == nil && bytes.Equal(current, content) {
		return nil
	}
	return writeAtomic(path, content, mode)
}

// writeAtomic replaces path with content: the container sees the old file or the new one, never half of one.
func writeAtomic(path string, content []byte, mode os.FileMode) error {
	temporary := path + ".tmp"
	if err := os.WriteFile(temporary, content, mode); err != nil {
		return err
	}
	if err := os.Chmod(temporary, mode); err != nil {
		return err
	}
	return os.Rename(temporary, path)
}
