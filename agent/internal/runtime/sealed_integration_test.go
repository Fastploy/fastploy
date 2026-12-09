//go:build integration

package runtime

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/containerd/containerd/v2/core/content"
	"github.com/containerd/containerd/v2/core/images"
	"github.com/containerd/errdefs"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const redis = "docker.io/library/redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe"

// sealedReconciler runs the real containerd with sealed bundles: fastploy-init from where install step 8 puts it, and
// the bundles' variables opened into a directory of their own.
func sealedReconciler(t *testing.T, s *sealer) *Reconciler {
	t.Helper()
	r := realReconciler(t, Store{Directory: t.TempDir()})
	r.Artifacts = s.artifacts(t)
	r.Secrets = Secrets{Directory: filepath.Join(t.TempDir(), "secrets")}
	r.Init = filepath.Join(integrationBinaries, InitBinary)
	return r
}

func execOutput(t *testing.T, r *Reconciler, id string, command ...string) (int, string) {
	t.Helper()
	var out limitedBuffer
	out.limit = 64 << 10
	process, err := r.ExecRuntime().Exec(context.Background(), id, ExecProcess{Command: command, Stdout: &out, Stderr: &out})
	if err != nil {
		t.Fatal(err)
	}
	code, err := process.Wait(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return code, out.String()
}

// TestRedisAuthenticatesWithItsSealedPassword is the Redis template's case: `--requirepass $(REDIS_PASSWORD)` expanded
// by fastploy-init, a command check and exec that receive the variables, PID 1 the App's own program with signals,
// and no plain value in containerd's metadata or anywhere the Agent keeps state on disk.
func TestRedisAuthenticatesWithItsSealedPassword(t *testing.T) {
	s := newSealer(t)
	r := sealedReconciler(t, s)
	runReconciler(t, r)
	hash := s.seal(t, v1.SealedBundle{
		Variables: []v1.Variable{{Name: "REDIS_PASSWORD", Value: secretValue}, {Name: "GREETING", Value: "a\nb"}},
		Files: []v1.SealedFile{{Path: "/etc/fastploy-test/secret.txt", Mode: 0o400,
			Content: base64.StdEncoding.EncodeToString([]byte("file " + secretValue))}},
	})
	replica := testReplica("it-redis")
	replica.Spec.Image, replica.Spec.Sealed = redis, &hash
	replica.Spec.Args = &[]string{"redis-server", "--requirepass", "$(REDIS_PASSWORD)"}
	replica.Spec.GracePeriodSeconds = 20
	replica.Spec.Readiness = &v1.Probe{Command: &[]string{"sh", "-c",
		`redis-cli --no-auth-warning -a "$REDIS_PASSWORD" ping | grep -q PONG`},
		PeriodSeconds: 1, TimeoutSeconds: 5, FailureThreshold: 3, SuccessThreshold: 1}
	// A busybox beside it, whose PID 1 stays root, so its environment can be read from the outside.
	sleeper := shellReplica("it-sleeper", "")
	sleeper.Spec.Command, sleeper.Spec.Args, sleeper.Spec.Sealed = &[]string{"sleep"}, &[]string{"3600"}, &hash
	sleeper.Spec.StopSignal = new("SIGKILL")
	revision := "1"
	if outcome := r.Execute(context.Background(), v1.Work{Revision: &revision},
		&v1.WorkloadsDesired{Replicas: []v1.Replica{replica, sleeper}}); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	within(t, 3*time.Minute, "Redis is ready by its authenticated command check", func() bool {
		return statusOf(r, "it-redis").Ready
	})
	if code, out := execOutput(t, r, "it-redis", "redis-cli", "ping"); !strings.Contains(out, "NOAUTH") {
		t.Fatalf("Redis answered without the password: %d %q", code, out)
	}
	if code, out := execOutput(t, r, "it-redis", "sh", "-c", `redis-cli --no-auth-warning -a "$REDIS_PASSWORD" ping`); strings.TrimSpace(out) != "PONG" {
		t.Fatalf("Redis refused its password: %d %q", code, out)
	}
	if _, cmdline := execOutput(t, r, "it-redis", "cat", "/proc/1/cmdline"); !strings.HasPrefix(cmdline, "redis-server") {
		t.Fatalf("PID 1 is not Redis: %q", cmdline)
	}
	within(t, time.Minute, "the busybox runs", func() bool { return phaseOf(r, "it-sleeper") == v1.PhaseRunning })
	_, environ := execOutput(t, r, "it-sleeper", "cat", "/proc/1/environ", "/proc/1/cmdline")
	if !strings.Contains(environ, "\x00REDIS_PASSWORD="+secretValue+"\x00GREETING=a\nb\x00") ||
		!strings.HasSuffix(environ, "\x00sleep\x003600\x00") || strings.Contains(environ, "/.fastploy/init") {
		t.Fatalf("PID 1's environment and command: %q", environ)
	}
	if _, env := execOutput(t, r, "it-redis", "env"); !strings.Contains(env, "REDIS_PASSWORD="+secretValue) {
		t.Fatalf("env in the container: %q", env)
	}
	if _, file := execOutput(t, r, "it-redis", "cat", "/etc/fastploy-test/secret.txt"); file != "file "+secretValue {
		t.Fatalf("the file mount: %q", file)
	}

	for _, directory := range []string{integrationPaths.Root, r.Store.Directory, r.Artifacts.Directory} {
		assertNoPlainValue(t, directory, secretValue)
	}
	spec, err := os.ReadFile(filepath.Join(integrationPaths.Root, "io.containerd.metadata.v1.bolt", "meta.db"))
	if err != nil || !bytes.Contains(spec, []byte("$(REDIS_PASSWORD)")) {
		t.Fatalf("containerd's metadata does not hold the spec as written: %v", err)
	}

	stopped := time.Now()
	revision = "2"
	if outcome := r.Execute(context.Background(), v1.Work{Revision: &revision}, &v1.WorkloadsDesired{}); outcome.State != v1.ResultSucceeded {
		t.Fatalf("outcome %+v", outcome)
	}
	within(t, 30*time.Second, "the containers and their tmpfs are gone", func() bool {
		containers, _ := integrationRuntime.List(context.Background())
		return len(containers) == 0 && !r.Secrets.Prepared("it-redis") && !r.Secrets.Prepared("it-sleeper")
	})
	if took := time.Since(stopped); took > 15*time.Second {
		t.Fatalf("Redis took %s to stop: SIGTERM did not reach it as PID 1", took)
	}
}

// TestAPrivateImagePullsWithTheSealedCredential serves busybox from a registry on the loopback that takes basic
// authentication only, and pulls it with and without the bundle's credential.
func TestAPrivateImagePullsWithTheSealedCredential(t *testing.T) {
	ctx := context.Background()
	if err := integrationRuntime.Pull(ctx, busybox, nil); err != nil {
		t.Fatal(err)
	}
	registry := servePrivateRegistry(t, busybox, "deploy", "pull-token")
	digest := busybox[strings.Index(busybox, "@"):]
	private := registry.host + "/private/busybox" + digest
	if err := integrationRuntime.Pull(ctx, private, nil); err == nil {
		t.Fatal("the private image pulled without a credential")
	}
	wrong := &v1.RegistryCredential{Host: registry.host, Username: "deploy", Password: "wrong"}
	if err := integrationRuntime.Pull(ctx, private, wrong); err == nil {
		t.Fatal("the private image pulled with a wrong password")
	}
	right := &v1.RegistryCredential{Host: registry.host, Username: "deploy", Password: "pull-token"}
	if err := integrationRuntime.Pull(ctx, private, right); err != nil {
		t.Fatal(err)
	}
	if registry.authorized() == 0 {
		t.Fatal("the registry saw no authorized request")
	}
	assertNoPlainValue(t, integrationPaths.Root, "pull-token")
}

type privateRegistry struct {
	host  string
	mu    sync.Mutex
	count int
}

func (p *privateRegistry) authorized() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.count
}

// servePrivateRegistry serves an image's blobs from the test containerd's content store, as a registry that answers
// only a request with the user and password.
func servePrivateRegistry(t *testing.T, ref, user, password string) *privateRegistry {
	t.Helper()
	ctx := context.Background()
	client, err := integrationRuntime.connected()
	if err != nil {
		t.Fatal(err)
	}
	image, err := client.GetImage(ctx, ref)
	if err != nil {
		t.Fatal(err)
	}
	store := client.ContentStore()
	blobs := map[string]ocispec.Descriptor{}
	data := map[string][]byte{}
	err = images.Walk(ctx, images.HandlerFunc(func(ctx context.Context, desc ocispec.Descriptor) ([]ocispec.Descriptor, error) {
		raw, err := content.ReadBlob(ctx, store, desc)
		if errdefs.IsNotFound(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		blobs[desc.Digest.String()], data[desc.Digest.String()] = desc, raw
		return images.Children(ctx, store, desc)
	}), image.Target())
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	registry := &privateRegistry{host: listener.Addr().String()}
	server := &http.Server{ReadHeaderTimeout: 5 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if u, p, ok := r.BasicAuth(); !ok || u != user || p != password {
			w.Header().Set("WWW-Authenticate", `Basic realm="fastploy-test"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		registry.mu.Lock()
		registry.count++
		registry.mu.Unlock()
		if r.URL.Path == "/v2/" {
			return
		}
		digest := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
		desc, ok := blobs[digest]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", desc.MediaType)
		w.Header().Set("Docker-Content-Digest", digest)
		w.Header().Set("Content-Length", fmt.Sprint(len(data[digest])))
		if r.Method == http.MethodGet {
			_, _ = w.Write(data[digest])
		}
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return registry
}
