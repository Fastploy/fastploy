//go:build integration

package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// These tests build a real image: the Agent clones a repository over SSH with a deploy key, runs a rootless
// BuildKit on a tiny Dockerfile with a RUN step and pushes the image to a registry, as on a Server, and builds it again
// from the registry's cache. The Git server and the registry listen on the guest at buildHost; each build container
// reaches them over a veth pair of its own (buildNetwork), as it reaches the Compute's registry over wg0.

const (
	buildHost         = "10.199.8.1"
	integrationGit    = "docker.io/alpine/git@sha256:9715cfe170c5ace9f686bf65e325bca30296b8ad7ba20a910e4db2df17a224d5"
	integrationKit    = "docker.io/moby/buildkit:v0.35.2-rootless@sha256:0d706fe3ed5604c894881c3c2b15a15f786f90520c3e40d3954b93c03db52585"
	integrationRegImg = "docker.io/library/registry:3.1.5@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586"
	buildDummy        = "fpbuild0"
)

// buildNetwork gives each container a veth pair to the guest: the container is 10.199.8.<n>/32 with a route to
// buildHost, which the guest holds on a dummy interface.
type buildNetwork struct {
	mu         sync.Mutex
	next       int
	resolvConf string
}

func (n *buildNetwork) Attach(_ context.Context, _, namespace string, _ netip.Addr) (netip.Addr, error) {
	n.mu.Lock()
	n.next++
	index := n.next + 1
	n.mu.Unlock()
	pid := strings.TrimSuffix(strings.TrimPrefix(namespace, "/proc/"), "/ns/net")
	address := fmt.Sprintf("10.199.8.%d", index)
	host, peer := fmt.Sprintf("fpb%dh", index), fmt.Sprintf("fpb%dc", index)
	steps := [][]string{
		{"ip", "link", "add", host, "type", "veth", "peer", "name", peer},
		{"ip", "link", "set", peer, "netns", pid},
		{"ip", "link", "set", host, "up"},
		{"ip", "route", "add", address + "/32", "dev", host},
		{"nsenter", "--net=" + namespace, "ip", "link", "set", peer, "name", "eth0"},
		{"nsenter", "--net=" + namespace, "ip", "address", "add", address + "/32", "dev", "eth0"},
		{"nsenter", "--net=" + namespace, "ip", "link", "set", "eth0", "up"},
		{"nsenter", "--net=" + namespace, "ip", "link", "set", "lo", "up"},
		{"nsenter", "--net=" + namespace, "ip", "route", "add", buildHost + "/32", "dev", "eth0"},
	}
	for _, step := range steps {
		if output, err := exec.Command(step[0], step[1:]...).CombinedOutput(); err != nil {
			return netip.Addr{}, fmt.Errorf("%v: %v: %s", step, err, output)
		}
	}
	return netip.MustParseAddr(address), nil
}

func (n *buildNetwork) ResolvConf() (string, error) { return n.resolvConf, nil }

// buildServers starts the Git server and the registry at buildHost and returns the deploy key, the known_hosts line
// and the commit of the repository's one commit.
func buildServers(t *testing.T) (key, knownHosts, commit string) {
	t.Helper()
	if output, err := exec.Command("ip", "link", "add", buildDummy, "type", "dummy").CombinedOutput(); err != nil {
		t.Fatalf("the dummy interface: %v: %s", err, output)
	}
	t.Cleanup(func() { _ = exec.Command("ip", "link", "delete", buildDummy).Run() })
	for _, args := range [][]string{{"address", "add", buildHost + "/32", "dev", buildDummy},
		{"link", "set", buildDummy, "up"}} {
		if output, err := exec.Command("ip", args...).CombinedOutput(); err != nil {
			t.Fatalf("ip %v: %v: %s", args, err, output)
		}
	}
	server := t.TempDir()
	gitServer := `set -eu
ssh-keygen -q -t ed25519 -N '' -f /srv/host
ssh-keygen -q -t ed25519 -N '' -f /srv/client
mkdir -p /root/.ssh && cp /srv/client.pub /root/.ssh/authorized_keys && chmod 700 /root/.ssh && chmod 600 /root/.ssh/authorized_keys
git init -q -b main /tmp/web && cd /tmp/web
# A RUN step needs a shell: the Git server's busybox and the musl loader it links against.
cp /bin/busybox /lib/ld-musl-*.so.1 .
printf 'FROM scratch\nCOPY hello.txt /hello.txt\nCOPY ld-musl-*.so.1 /lib/\nCOPY busybox /bin/busybox\nRUN ["/bin/busybox", "cp", "/hello.txt", "/ran.txt"]\n' > Dockerfile
echo 'hello from a Fastploy build' > hello.txt
git add . && git -c user.name=t -c user.email=t@example.com commit -qm one
git clone -q --bare /tmp/web /srv/web.git
git -C /srv/web.git rev-parse HEAD > /srv/commit.tmp && mv /srv/commit.tmp /srv/commit
exec /usr/sbin/sshd -D -e -p 2222 -o ListenAddress=` + buildHost + ` -h /srv/host -o PermitRootLogin=prohibit-password -o StrictModes=no -o PasswordAuthentication=no
`
	data := t.TempDir()
	hostContainer(t, "fp-t1-git", integrationGit, []string{"sh", "-c", gitServer}, nil,
		[]Mount{{Source: server, Destination: "/srv", Volume: true}})
	hostContainer(t, "fp-t1-registry", integrationRegImg, nil,
		[]string{"REGISTRY_HTTP_ADDR=" + buildHost + ":5000", "REGISTRY_STORAGE_FILESYSTEM_ROOTDIRECTORY=/data"},
		[]Mount{{Source: data, Destination: "/data", Volume: true}})
	within(t, 60*time.Second, "the Git server's repository", func() bool {
		_, err := os.Stat(filepath.Join(server, "commit"))
		return err == nil
	})
	within(t, 60*time.Second, "the registry", func() bool {
		response, err := http.Get("http://" + buildHost + ":5000/v2/")
		if err != nil {
			return false
		}
		response.Body.Close()
		return response.StatusCode == http.StatusOK
	})
	read := func(name string) string {
		content, err := os.ReadFile(filepath.Join(server, name))
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(content))
	}
	hostKey := strings.Fields(read("host.pub"))
	return read("client") + "\n", fmt.Sprintf("[%s]:2222 %s %s\n", buildHost, hostKey[0], hostKey[1]), read("commit")
}

// hostContainer runs image in the guest's network namespace for the test.
func hostContainer(t *testing.T, id, image string, command, env []string, mounts []Mount) {
	t.Helper()
	ctx := context.Background()
	if err := integrationRuntime.Pull(ctx, image, nil); err != nil {
		t.Fatal(err)
	}
	spec := v1.RuntimeSpec{Image: image}
	if command != nil {
		spec.Command = &command
	}
	if err := integrationRuntime.Create(ctx, Create{ID: id, Spec: spec, Env: env, Mounts: mounts, HostNetwork: true,
		Labels: map[string]string{LabelNetwork: NetworkHost}}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = integrationRuntime.Remove(context.Background(), id) })
	if _, err := integrationRuntime.Start(ctx, id, nil); err != nil {
		t.Fatal(err)
	}
}

// buildScript is what the control plane's script does for a Dockerfile, reduced to the build, its cache and the push.
const buildScript = `set -eu
buildctl-daemonless.sh build --frontend dockerfile.v0 \
  --local context=/workspace/source --local dockerfile=/workspace/source \
  --output type=image,name=` + buildHost + `:5000/app-1:latest,push=true \
  --export-cache type=registry,ref=` + buildHost + `:5000/app-1:buildcache,mode=max \
  --import-cache type=registry,ref=` + buildHost + `:5000/app-1:buildcache \
  --secret id=GREETING,src=/build-variables/GREETING \
  --metadata-file /workspace/metadata.json
`

// prepareScript stands for the control plane's: it runs as the build's user beside the clone, without the registry login.
const prepareScript = `set -eu
test -f /workspace/source/Dockerfile
test "$(cat /build-variables/GREETING)" = a-build-variable-value
test ! -e /home/user/.docker/config.json
mkdir -p /workspace/plan
echo prepared
`

func TestABuildClonesOverSSHBuildsWithRootlessBuildKitPushesAndReusesTheCache(t *testing.T) {
	// Where AppArmor restricts user namespaces, as on Ubuntu 26.04, the build loads its profile; the log says which.
	restrict, _ := os.ReadFile("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
	_, profiles := os.Stat("/sys/kernel/security/apparmor/profiles")
	parser, _ := exec.LookPath("apparmor_parser")
	t.Logf("apparmor_restrict_unprivileged_userns=%q, AppArmor profiles readable: %v, apparmor_parser: %q",
		strings.TrimSpace(string(restrict)), profiles == nil, parser)
	resolvConf := filepath.Join(t.TempDir(), "resolv.conf")
	if err := os.WriteFile(resolvConf, []byte("nameserver "+buildHost+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	integrationRuntime.Network = &buildNetwork{resolvConf: resolvConf}
	t.Cleanup(func() { integrationRuntime.Network = nil })
	key, knownHosts, commit := buildServers(t)
	directory := t.TempDir()
	recorder := &buildRecorder{outcomes: map[string]work.Outcome{}, started: map[string]bool{}}
	reconciler := realReconciler(t, Store{Directory: t.TempDir()})
	reconciler.Secrets = Secrets{Directory: t.TempDir()}
	builds := &Builds{Reconciler: reconciler, Directory: directory,
		Open:   func(sealed []byte) ([]byte, error) { return sealed, nil },
		Finish: recorder.finish, Progress: recorder.report}
	secrets := v1.BuildSecrets{
		Variables: []v1.Variable{{Name: "GREETING", Value: "a-build-variable-value"}},
		Git:       &v1.GitCredential{PrivateKey: &key, KnownHosts: &knownHosts},
		Registry:  v1.RegistryCredential{Host: buildHost + ":5000", Username: testBuildUser, Password: "unused"},
	}
	sealed, err := json.Marshal(secrets)
	if err != nil {
		t.Fatal(err)
	}
	memory := int64(2 << 30)
	run := func(id string) (work.Outcome, string) {
		t.Helper()
		run := v1.BuildRun{ID: id, App: "app-1", Environment: "prod",
			Git:   v1.BuildGit{URL: "ssh://root@" + buildHost + ":2222/srv/web.git", Branch: new("main"), Commit: commit},
			Image: integrationKit, GitImage: integrationGit, Prepare: new(prepareScript),
			Script: buildScript, Registry: buildHost + ":5000",
			Resources:      v1.BuildResources{MemoryLimitBytes: &memory},
			TimeoutSeconds: 600, Sealed: base64.StdEncoding.EncodeToString(sealed)}
		workID := "0a1b2c3d-0052-4000-8000-0000000000" + id[len(id)-2:]
		if outcome := builds.Run(context.Background(), v1.Work{ID: workID}, &run); outcome.State != v1.ResultRunning {
			t.Fatalf("the build did not start: %+v", outcome)
		}
		var outcome work.Outcome
		within(t, 10*time.Minute, "the build's end", func() bool {
			var ok bool
			outcome, ok = recorder.outcome(workID)
			return ok
		})
		log, _ := os.ReadFile(filepath.Join(integrationRuntime.Logs, id, currentLog))
		return outcome, string(log)
	}

	first, log := run("b0000000000a1")
	if first.State != v1.ResultSucceeded {
		t.Fatalf("the first build failed: %+v\n%s", first, log)
	}
	digest := *first.Data.(v1.BuildResult).Digest
	request, _ := http.NewRequest(http.MethodHead, fmt.Sprintf("http://%s:5000/v2/app-1/manifests/%s", buildHost,
		digest), nil)
	request.Header.Set("Accept", "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, "+
		"application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json")
	response, err := http.DefaultClient.Do(request)
	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("the registry does not hold %s: %v %v", digest, response, err)
	}
	if !strings.Contains(log, "prepared") {
		t.Fatalf("the build was not prepared:\n%s", log)
	}
	if strings.Contains(log, "a-build-variable-value") || strings.Contains(log, "PRIVATE KEY") {
		t.Fatalf("the log holds a secret:\n%s", log)
	}
	if _, err := os.Stat(filepath.Join(directory, "b0000000000a1", "workspace")); !os.IsNotExist(err) {
		t.Fatalf("the workspace was left: %v", err)
	}

	second, log := run("b0000000000a2")
	if second.State != v1.ResultSucceeded {
		t.Fatalf("the second build: %+v\n%s", second, log)
	}
	if !strings.Contains(log, "importing cache manifest from "+buildHost+":5000/app-1:buildcache") ||
		!strings.Contains(log, "CACHED") {
		t.Fatalf("the second build did not use the registry's cache:\n%s", log)
	}
	t.Logf("built %s, then again from the cache", digest)
}
