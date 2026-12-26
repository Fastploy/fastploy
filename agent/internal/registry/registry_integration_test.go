//go:build integration && linux

package registry

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	containerd "github.com/containerd/containerd/v2/client"
	"github.com/containerd/containerd/v2/core/images"
	"github.com/containerd/containerd/v2/core/remotes/docker"
	"github.com/containerd/containerd/v2/core/runtime/v2/logging"
	"github.com/containerd/platforms"
	"golang.org/x/sys/unix"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
)

// Real containerd, runc and the shim (from FASTPLOY_RUNTIME_BINARIES or where install step 8
// puts them), as root in the go-integration guest. Distribution runs in its container on MinIO, its proxy listens in a
// network namespace of its own, as on another Server across wg0, and containerd pulls through it.

const (
	busybox    = "docker.io/library/busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec"
	minioImage = "docker.io/pgsty/minio:RELEASE.2026-08-04T00-00-00Z@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372"
	minioPort  = "127.0.0.1:19000"
	minioUser  = "fastploy-test"
	minioKey   = "fastploy-test-secret"
	bucket     = "fastploy-registry-t1"
)

var integration struct {
	runtime *fpruntime.Containerd
	socket  string
	root    string
}

func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == "logger" {
		logging.Run(func(_ context.Context, config *logging.Config, ready func() error) error {
			return fpruntime.RunLogger(os.Args[2], config.ID, config.Stdout, config.Stderr, ready)
		})
		return
	}
	code, err := withContainerd(m)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	os.Exit(code)
}

// withContainerd starts containerd with its own root, state and socket for the run, as install step 8 configures it.
func withContainerd(m *testing.M) (int, error) {
	binaries := os.Getenv("FASTPLOY_RUNTIME_BINARIES")
	if binaries == "" {
		binaries = fpruntime.SystemInstallPaths().Binaries
	}
	directory, err := os.MkdirTemp("", "fastploy-registry-")
	if err != nil {
		return 0, err
	}
	defer os.RemoveAll(directory)
	integration.root = filepath.Join(directory, "root")
	integration.socket = filepath.Join(directory, "containerd.sock")
	config := fmt.Sprintf("version = 3\nroot = %q\nstate = %q\ndisabled_plugins = [\"io.containerd.grpc.v1.cri\", "+
		"\"io.containerd.cri.v1.images\", \"io.containerd.cri.v1.runtime\", "+
		"\"io.containerd.podsandbox.controller.v1.podsandbox\", \"io.containerd.nri.v1.nri\"]\n[grpc]\n  address = %q\n"+
		"[ttrpc]\n  address = %q\n", integration.root, filepath.Join(directory, "state"), integration.socket,
		integration.socket+".ttrpc")
	if err := os.WriteFile(filepath.Join(directory, "config.toml"), []byte(config), 0o600); err != nil {
		return 0, err
	}
	logger, err := os.Executable()
	if err != nil {
		return 0, err
	}
	integration.runtime = &fpruntime.Containerd{Address: integration.socket, Logger: logger,
		Logs: filepath.Join(directory, "logs"), FIFOs: filepath.Join(directory, "fifo"), Cgroups: fpruntime.CgroupRoot,
		Runc: filepath.Join(directory, "runc")}
	logFile, err := os.Create(filepath.Join(directory, "containerd.log"))
	if err != nil {
		return 0, err
	}
	daemon := exec.Command(filepath.Join(binaries, "containerd"), "--config", filepath.Join(directory, "config.toml"))
	daemon.Env = append(os.Environ(), "PATH="+binaries+":"+os.Getenv("PATH"))
	daemon.Stderr = logFile
	if err := daemon.Start(); err != nil {
		return 0, err
	}
	defer func() { _ = daemon.Process.Kill(); _ = daemon.Wait() }()
	if err := until(20*time.Second, func() error { return integration.runtime.Healthy(context.Background()) }); err != nil {
		log, _ := os.ReadFile(filepath.Join(directory, "containerd.log"))
		return 0, fmt.Errorf("containerd did not answer: %w: %s", err, log)
	}
	code := m.Run()
	for _, id := range []string{ContainerID, "fp-t1-minio"} {
		_ = integration.runtime.Remove(context.Background(), id)
	}
	_ = integration.runtime.Close()
	return code, nil
}

// until polls check every 200 ms until it passes or the deadline passes.
func until(limit time.Duration, check func() error) error {
	deadline := time.Now().Add(limit)
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		err := check()
		if err == nil || time.Now().After(deadline) {
			return err
		}
		<-ticker.C
	}
}

// startMinIO runs MinIO on the Server's loopback, in a container of its own, with a bucket for the registry.
func startMinIO(t *testing.T) {
	t.Helper()
	ctx := context.Background()
	data := t.TempDir()
	// MinIO reads its root password from a file, so its own container spec in containerd's metadata carries no secret.
	secrets := t.TempDir()
	if err := os.WriteFile(filepath.Join(secrets, "password"), []byte(minioKey), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := integration.runtime.Pull(ctx, minioImage, nil); err != nil {
		t.Fatal(err)
	}
	args := []string{"server", "/data", "--address", minioPort}
	if err := integration.runtime.Create(ctx, fpruntime.Create{ID: "fp-t1-minio",
		Spec:   v1.RuntimeSpec{Image: minioImage, Args: &args},
		Labels: map[string]string{fpruntime.LabelNetwork: fpruntime.NetworkHost}, HostNetwork: true,
		Mounts: []fpruntime.Mount{{Source: data, Destination: "/data", Volume: true},
			{Source: secrets, Destination: "/run/minio", ReadOnly: true}},
		Env: []string{"MINIO_ROOT_USER=" + minioUser, "MINIO_ROOT_PASSWORD_FILE=/run/minio/password"}}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = integration.runtime.Remove(context.Background(), "fp-t1-minio") })
	if _, err := integration.runtime.Start(ctx, "fp-t1-minio", nil); err != nil {
		t.Fatal(err)
	}
	// MinIO answers as live before its storage takes requests.
	if err := until(60*time.Second, func() error { return statusOf("PUT", "/"+bucket, http.StatusOK) }); err != nil {
		t.Fatalf("MinIO did not make the bucket: %v", err)
	}
}

// statusOf sends a request to MinIO, signed with its root key (AWS Signature Version 4, no body).
func statusOf(method, path string, want int) error {
	request, err := http.NewRequest(method, "http://"+minioPort+path, nil)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	day, stamp := now.Format("20060102"), now.Format("20060102T150405Z")
	empty := sha256.Sum256(nil)
	payload := hex.EncodeToString(empty[:])
	request.Header.Set("x-amz-date", stamp)
	request.Header.Set("x-amz-content-sha256", payload)
	canonical := strings.Join([]string{method, path, "", "host:" + minioPort, "x-amz-content-sha256:" + payload,
		"x-amz-date:" + stamp, "", "host;x-amz-content-sha256;x-amz-date", payload}, "\n")
	scope := day + "/us-east-1/s3/aws4_request"
	hashed := sha256.Sum256([]byte(canonical))
	toSign := "AWS4-HMAC-SHA256\n" + stamp + "\n" + scope + "\n" + hex.EncodeToString(hashed[:])
	key := []byte("AWS4" + minioKey)
	for _, part := range []string{day, "us-east-1", "s3", "aws4_request", toSign} {
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte(part))
		key = mac.Sum(nil)
	}
	request.Header.Set("Authorization", fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, "+
		"SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=%s", minioUser, scope, hex.EncodeToString(key)))
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return err
	}
	_ = response.Body.Close()
	if response.StatusCode != want {
		return fmt.Errorf("%s %s: %s", method, path, response.Status)
	}
	return nil
}

// namespace is a network namespace joined to this one by a veth pair, as another Server is across wg0: this side is
// 10.199.<n>.1, the other 10.199.<n>.2.
func namespace(t *testing.T) (path, address string) {
	t.Helper()
	name := "fpreg" + strconv.Itoa(os.Getpid()%10000)
	run := func(args ...string) {
		t.Helper()
		if output, err := exec.Command("ip", args...).CombinedOutput(); err != nil {
			t.Fatalf("ip %v: %v: %s", args, err, output)
		}
	}
	run("netns", "add", name)
	t.Cleanup(func() { _ = exec.Command("ip", "netns", "delete", name).Run() })
	run("link", "add", name+"h", "type", "veth", "peer", "name", name+"p")
	t.Cleanup(func() { _ = exec.Command("ip", "link", "delete", name+"h").Run() })
	run("link", "set", name+"p", "netns", name)
	run("address", "add", "10.199.7.1/30", "dev", name+"h")
	run("link", "set", name+"h", "up")
	run("-n", name, "address", "add", "10.199.7.2/30", "dev", name+"p")
	run("-n", name, "link", "set", name+"p", "up")
	run("-n", name, "link", "set", "lo", "up")
	return "/var/run/netns/" + name, "10.199.7.2:5000"
}

// listenIn opens a listener on a thread switched into the namespace at path: the socket stays there.
func listenIn(path string) func(network, address string) (net.Listener, error) {
	return func(network, address string) (net.Listener, error) {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		origin, err := os.Open("/proc/thread-self/ns/net")
		if err != nil {
			return nil, err
		}
		defer origin.Close()
		target, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		defer target.Close()
		if err := unix.Setns(int(target.Fd()), unix.CLONE_NEWNET); err != nil {
			return nil, err
		}
		defer func() {
			if err := unix.Setns(int(origin.Fd()), unix.CLONE_NEWNET); err != nil {
				panic(err)
			}
		}()
		return net.Listen(network, address)
	}
}

// push copies busybox's manifest for this platform into the Compute's registry as repository:tag, signed in as
// username, and returns its digest.
func push(t *testing.T, client *containerd.Client, address, repository, tag, username string) (string, error) {
	t.Helper()
	ctx := context.Background()
	image, err := client.GetImage(ctx, busybox)
	if err != nil {
		t.Fatal(err)
	}
	manifests, err := images.LimitManifests(images.ChildrenHandler(client.ContentStore()), platforms.Default(), 1)(
		ctx, image.Target())
	if err != nil || len(manifests) != 1 {
		t.Fatalf("busybox's manifest: %v %v", manifests, err)
	}
	authorizer := docker.NewDockerAuthorizer(docker.WithAuthCreds(func(string) (string, string, error) {
		return username, Password(testKey, username), nil
	}))
	resolver := docker.NewResolver(docker.ResolverOptions{Hosts: docker.ConfigureDefaultRegistries(
		docker.WithPlainHTTP(func(string) (bool, error) { return true, nil }), docker.WithAuthorizer(authorizer))})
	err = client.Push(ctx, address+"/"+repository+":"+tag, manifests[0], containerd.WithResolver(resolver))
	return manifests[0].Digest.String(), err
}

// secretsOnDisk lists the files under root that hold any of secrets.
func secretsOnDisk(t *testing.T, root string, secrets ...string) []string {
	t.Helper()
	var found []string
	_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !entry.Type().IsRegular() {
			return nil
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return nil
		}
		for _, secret := range secrets {
			if bytes.Contains(content, []byte(secret)) {
				found = append(found, fmt.Sprintf("%s holds %q", path, secret[:4]+"…"))
			}
		}
		return nil
	})
	return found
}

// requestAs sends a request to the registry as username and answers its status, or why it was cut.
func requestAs(method, url, username string, body io.Reader, size int64) (*http.Response, error) {
	request, err := http.NewRequest(method, url, body)
	if err != nil {
		return nil, err
	}
	request.ContentLength = size
	request.SetBasicAuth(username, Password(testKey, username))
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return nil, err
	}
	return response, response.Body.Close()
}

// pushLayer uploads a layer as containerd and BuildKit do, in one PUT, of which only the first sent bytes arrive.
func pushLayer(t *testing.T, address, username string, layer []byte, sent int) error {
	t.Helper()
	started, err := requestAs("POST", "http://"+address+"/v2/app-a/blobs/uploads/", username, nil, 0)
	if err != nil || started.StatusCode != http.StatusAccepted {
		t.Fatalf("an upload did not start: %v %v", started, err)
	}
	location, err := started.Location()
	if err != nil {
		t.Fatal(err)
	}
	query := location.Query()
	query.Set("digest", digestOf(layer))
	location.RawQuery = query.Encode()
	var body io.Reader = bytes.NewReader(layer)
	if sent < len(layer) {
		body = io.MultiReader(bytes.NewReader(layer[:sent]), iotest.ErrReader(errors.New("the link broke")))
	}
	done, err := requestAs("PUT", location.String(), username, body, int64(len(layer)))
	if err != nil {
		return err
	}
	if done.StatusCode != http.StatusCreated {
		return errors.New(done.Status)
	}
	return nil
}

func digestOf(content []byte) string {
	sum := sha256.Sum256(content)
	return "sha256:" + hex.EncodeToString(sum[:])
}

func TestContainerdPullsFromTheComputesRegistryAcrossANetworkNamespace(t *testing.T) {
	ctx := context.Background()
	startMinIO(t)
	path, address := namespace(t)
	now := time.Now()
	expires := now.Add(72 * time.Hour)
	credentials := &fpruntime.Credentials{Directory: t.TempDir(),
		Open: func(sealed []byte) ([]byte, error) { return sealed, nil }, Now: func() time.Time { return now }}
	key, _ := v1.Encode(v1.StorageKey{AccessKeyID: minioUser, SecretAccessKey: minioKey})
	formatted := expires.UTC().Format(time.RFC3339)
	revision := "sha256:t1"
	outcome := credentials.Execute(ctx, v1.Work{Revision: &revision}, &v1.StorageCredentials{
		Credentials: []v1.StorageCredential{{ID: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f",
			Consumer: v1.StorageConsumerRegistry, Subject: "registry", Bucket: bucket, Endpoint: "http://" + minioPort,
			Region: "us-east-1", PathStyle: true, Prefix: "organizations/org-1/computes/compute-1/registry/",
			ExpiresAt: &formatted, SealedKey: base64.StdEncoding.EncodeToString(key)}},
		Registry: &v1.ComputeRegistry{Image: registryImage,
			SealedKey: base64.StdEncoding.EncodeToString(testKey)}})
	if outcome.State != v1.ResultSucceeded {
		t.Fatal(outcome.Error)
	}
	directory, err := os.MkdirTemp("/run", "fpreg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(directory) })
	registry := &Registry{Containers: integration.runtime, Credentials: credentials, Directory: directory,
		Address: func() (string, error) { return address, nil }, Listen: listenIn(path),
		Now: func() time.Time { return now }}
	t.Cleanup(func() {
		registry.closeListener()
		_ = integration.runtime.Remove(context.Background(), ContainerID)
	})
	if err := registry.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	if err := until(60*time.Second, func() error {
		response, err := http.Get("http://" + address + "/v2/")
		if err != nil {
			return err
		}
		_ = response.Body.Close()
		if response.StatusCode != http.StatusUnauthorized {
			return errors.New(response.Status)
		}
		// Distribution answers once its socket is there.
		_, err = os.Stat(filepath.Join(directory, "socket", socketName))
		return err
	}); err != nil {
		t.Fatalf("the registry did not answer: %v", err)
	}

	client, err := containerd.New(integration.socket, containerd.WithDefaultNamespace(fpruntime.Namespace))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if err := integration.runtime.Pull(ctx, busybox, nil); err != nil {
		t.Fatal(err)
	}
	build := buildUsername("app-a", now.Add(time.Hour))
	// A cut upload can't be taken up again, so the layer goes again from its start, with the same credential.
	layer := bytes.Repeat([]byte("layer"), 2<<20)
	if err := pushLayer(t, address, build, layer, len(layer)/2); err == nil || !strings.Contains(err.Error(), "the link broke") {
		t.Fatalf("a cut upload: %v", err)
	}
	blob := "http://" + address + "/v2/app-a/blobs/" + digestOf(layer)
	if held, err := requestAs("HEAD", blob, build, nil, 0); err != nil || held.StatusCode != http.StatusNotFound {
		t.Fatalf("the registry holds half a layer: %v %v", held, err)
	}
	if err := pushLayer(t, address, build, layer, len(layer)); err != nil {
		t.Fatalf("the layer again: %v", err)
	}
	if held, err := requestAs("HEAD", blob, build, nil, 0); err != nil || held.StatusCode != http.StatusOK {
		t.Fatalf("the layer sent again: %v %v", held, err)
	}
	digest, err := push(t, client, address, "app-a", buildName, build)
	if err != nil {
		t.Fatalf("a build's push to its own App: %v", err)
	}
	// Its Agent ended the credential and crashed before it said so: the control plane takes the image off the tag, and
	// the build's next attempt pushes it.
	if ended, err := requestAs("DELETE", "http://"+address+fpruntime.BuildCredentialPath, build, nil, 0); err != nil ||
		ended.StatusCode != http.StatusNoContent {
		t.Fatalf("the credential's end: %v %v", ended, err)
	}
	if _, err := push(t, client, address, "app-a", buildName, build); err == nil {
		t.Fatal("a build's credential outlived it")
	}
	untag := httptest.NewRequest("DELETE", "http://agent"+Prefix+"v2/app-a/manifests/"+buildName, nil)
	untag.Header.Set(AdminHeader, admin)
	answer := httptest.NewRecorder()
	registry.Proxy().Admin().ServeHTTP(answer, untag)
	if answer.Code != http.StatusAccepted {
		t.Fatalf("taking the image off its tag: %d %s", answer.Code, answer.Body)
	}
	build = attemptUsername("app-a", 2, now.Add(time.Hour))
	if _, err := push(t, client, address, "app-a", buildName, build); err != nil {
		t.Fatalf("the build's next attempt: %v", err)
	}
	if _, err := push(t, client, address, "app-b", buildName, build); err == nil ||
		!strings.Contains(err.Error(), "403") {
		t.Fatalf("a build's push to another App: %v", err)
	}
	if _, err := push(t, client, address, "app-a", "bba9876543210", build); err == nil ||
		!strings.Contains(err.Error(), "403") {
		t.Fatalf("a build's push to another build's tag: %v", err)
	}
	if _, err := push(t, client, address, "app-b", buildName, buildUsername("app-b", now.Add(time.Hour))); err != nil {
		t.Fatalf("app-b's build: %v", err)
	}

	// Another Server's containerd pulls by digest through the pull credential, held in memory only.
	pullPassword := Password(testKey, UsernamePull)
	pullCredential := &v1.RegistryCredential{Host: fpruntime.ComputeRegistry, Username: UsernamePull,
		Password: pullPassword}
	puller := integration.runtime
	puller.Registry = func() string { return address }
	reference := fpruntime.ComputeRegistry + "/app-a@" + digest
	if err := puller.Pull(ctx, reference, pullCredential); err != nil {
		t.Fatalf("the pull: %v", err)
	}
	if err := puller.Pull(ctx, fpruntime.ComputeRegistry+"/app-b@"+digest, nil); err == nil {
		t.Fatal("a pull without the credential succeeded")
	}
	if found := secretsOnDisk(t, integration.root, pullPassword, minioKey); len(found) > 0 {
		t.Fatalf("containerd's root holds a credential: %v", found)
	}
	// The layers are in the Compute's folder of the bucket, which only this Server's registry reaches.
	if err := statusOf("HEAD", "/"+bucket+"/organizations/org-1/computes/compute-1/registry/docker/registry/v2/"+
		"repositories/app-a/_manifests/tags/"+buildName+"/current/link", http.StatusOK); err != nil {
		t.Fatalf("the image in the bucket: %v", err)
	}

	// The control plane away past the credential's life. What a Server has keeps running; a new pull fails
	// with the sentence that names the expired credential.
	now = expires.Add(time.Minute)
	if err := puller.Pull(ctx, reference, pullCredential); err != nil {
		t.Fatalf("an image already on the Server: %v", err)
	}
	err = puller.Pull(ctx, fpruntime.ComputeRegistry+"/app-b@"+digest, pullCredential)
	if err == nil || !strings.Contains(err.Error(), "The image registry's storage credential expired at "+formatted) {
		t.Fatalf("a new pull after the expiry: %v", err)
	}
}
