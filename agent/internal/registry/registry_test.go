package registry

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	registryImage = "docker.io/library/registry:3.1.2@sha256:ddf754342cfc8acc51a56d5d0ab6af06826461864460636d8bd5c546dab2a7b8"
	storageSecret = "storage-secret-0001"
)

// fakeContainers is Fastploy's containerd as the registry sees it.
type fakeContainers struct {
	mu         sync.Mutex
	containers map[string]*fpruntime.Container
	created    []fpruntime.Create
	pulled     []string
	started    int
	removed    int
	exec       func(ctx context.Context, process fpruntime.ExecProcess) (int, error)
	commands   [][]string
}

func newFakeContainers() *fakeContainers {
	return &fakeContainers{containers: map[string]*fpruntime.Container{}}
}

func (f *fakeContainers) Pull(_ context.Context, image string, credential *v1.RegistryCredential) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if credential != nil {
		return errors.New("the registry's image is public")
	}
	f.pulled = append(f.pulled, image)
	return nil
}

func (f *fakeContainers) Get(_ context.Context, id string) (fpruntime.Container, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	container, ok := f.containers[id]
	if !ok {
		return fpruntime.Container{}, fpruntime.ErrNotFound
	}
	return *container, nil
}

func (f *fakeContainers) Create(_ context.Context, create fpruntime.Create) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.containers[create.ID]; ok {
		return errors.New("the container exists")
	}
	f.created = append(f.created, create)
	f.containers[create.ID] = &fpruntime.Container{ID: create.ID, Labels: create.Labels, Task: fpruntime.TaskNone}
	return nil
}

func (f *fakeContainers) Start(_ context.Context, id string) (fpruntime.Started, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	container, ok := f.containers[id]
	if !ok {
		return fpruntime.Started{}, fpruntime.ErrNotFound
	}
	container.Task = fpruntime.TaskRunning
	f.started++
	return fpruntime.Started{PID: 42}, nil
}

func (f *fakeContainers) Remove(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.containers[id]; ok {
		f.removed++
	}
	delete(f.containers, id)
	return nil
}

func (f *fakeContainers) Exec(ctx context.Context, _ string, process fpruntime.ExecProcess) (fpruntime.Process, error) {
	f.mu.Lock()
	f.commands = append(f.commands, process.Command)
	f.mu.Unlock()
	return &fakeProcess{ctx: ctx, run: func() (int, error) { return f.exec(ctx, process) }}, nil
}

func (f *fakeContainers) stop(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.containers[id].Task = fpruntime.TaskStopped
}

type fakeProcess struct {
	ctx    context.Context
	run    func() (int, error)
	killed bool
}

func (p *fakeProcess) Wait(context.Context) (int, error) {
	code, err := p.run()
	if p.ctx.Err() != nil {
		return -1, p.ctx.Err()
	}
	return code, err
}
func (p *fakeProcess) OOMKilled() bool                        { return false }
func (p *fakeProcess) Resize(context.Context, int, int) error { return nil }
func (p *fakeProcess) CloseStdin(context.Context) error       { return nil }
func (p *fakeProcess) Kill(context.Context) error             { p.killed = true; return nil }

// testRegistry is a Server's registry over a credentials store whose "sealing" is the identity, so a test writes
// what the control plane seals.
type testRegistry struct {
	*Registry
	containers *fakeContainers
	now        time.Time
}

func newTestRegistry(t *testing.T) *testRegistry {
	t.Helper()
	// A short directory: a Unix socket's path is limited to about 100 bytes.
	directory, err := os.MkdirTemp("/tmp", "fpreg")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(directory) })
	test := &testRegistry{containers: newFakeContainers(), now: time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)}
	credentials := &fpruntime.Credentials{Directory: t.TempDir(),
		Open: func(sealed []byte) ([]byte, error) { return sealed, nil }, Now: func() time.Time { return test.now }}
	test.Registry = &Registry{Containers: test.containers, Credentials: credentials,
		Directory: filepath.Join(directory, "registry"), Address: func() (string, error) { return "127.0.0.1:0", nil },
		Now: func() time.Time { return test.now }}
	t.Cleanup(test.closeListener)
	return test
}

type document struct {
	registry     bool
	expiresAt    *time.Time
	redeployedAt *string
	accessKey    string
}

func (test *testRegistry) keep(t *testing.T, revision string, d document) {
	t.Helper()
	accessKey := d.accessKey
	if accessKey == "" {
		accessKey = "key-registry"
	}
	token := "session-token"
	key, _ := v1.Encode(v1.StorageKey{AccessKeyID: accessKey, SecretAccessKey: storageSecret, SessionToken: &token})
	credential := v1.StorageCredential{ID: "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f", Consumer: v1.StorageConsumerRegistry,
		Subject: "registry", Bucket: "fastploy-backups", Endpoint: "https://storage.example.com", Region: "auto",
		PathStyle: true, Prefix: "organizations/org-1/computes/compute-1/registry/",
		SealedKey: base64.StdEncoding.EncodeToString(key)}
	if d.expiresAt != nil {
		formatted := d.expiresAt.UTC().Format(time.RFC3339)
		credential.ExpiresAt = &formatted
	}
	payload := v1.StorageCredentials{Credentials: []v1.StorageCredential{credential}}
	if d.registry {
		payload.Registry = &v1.ComputeRegistry{Image: registryImage, RedeployedAt: d.redeployedAt,
			SealedKey: base64.StdEncoding.EncodeToString(testKey)}
	}
	outcome := test.Credentials.Execute(context.Background(), v1.Work{Revision: &revision}, &payload)
	if outcome.State != v1.ResultSucceeded {
		t.Fatalf("the document was refused: %s", outcome.Error)
	}
}

func (test *testRegistry) sync(t *testing.T) {
	t.Helper()
	if err := test.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
}

func (test *testRegistry) file(t *testing.T, name string) string {
	t.Helper()
	content, err := os.ReadFile(filepath.Join(test.configDirectory(), name))
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

func TestRunsTheRegistryWhereTheDocumentSaysOnTheComputesStorage(t *testing.T) {
	test := newTestRegistry(t)
	expires := test.now.Add(72 * time.Hour)
	test.keep(t, "sha256:1", document{registry: true, expiresAt: &expires})
	test.sync(t)

	if !slices.Equal(test.containers.pulled, []string{registryImage}) || len(test.containers.created) != 1 ||
		test.containers.started != 1 {
		t.Fatalf("pulled %v, created %d, started %d", test.containers.pulled, len(test.containers.created),
			test.containers.started)
	}
	create := test.containers.created[0]
	if create.ID != ContainerID || !create.HostNetwork || create.Spec.User.UID != uid ||
		create.Labels[fpruntime.LabelNetwork] != fpruntime.NetworkHost || create.Labels[fpruntime.LabelReplica] != "" ||
		!slices.Equal(*create.Spec.Args, []string{"/fastploy/config.yml"}) ||
		!slices.Contains(create.Env, "AWS_CONFIG_FILE=/fastploy/aws-config") {
		t.Fatalf("the container: %+v", create)
	}
	if len(create.Mounts) != 2 || create.Mounts[0].Volume || !create.Mounts[1].Volume ||
		create.Mounts[1].Destination != mountSocket {
		t.Fatalf("the mounts: %+v", create.Mounts)
	}
	config := test.file(t, "config.yml")
	for _, want := range []string{`rootdirectory: "/organizations/org-1/computes/compute-1/registry"`,
		`bucket: "fastploy-backups"`, "disable: true", "net: unix", "addr: /socket/registry.sock",
		"relativeurls: true", "forcepathstyle: true"} {
		if !strings.Contains(config, want) {
			t.Errorf("the configuration lacks %q:\n%s", want, config)
		}
	}
	if strings.Contains(config, storageSecret) {
		t.Fatal("the configuration holds the storage key")
	}
	var credential map[string]any
	if err := json.Unmarshal([]byte(test.file(t, "credential.json")), &credential); err != nil ||
		credential["SecretAccessKey"] != storageSecret || credential["SessionToken"] != "session-token" ||
		credential["Expiration"] != expires.Format(time.RFC3339) || credential["Version"] != float64(1) {
		t.Fatalf("the credential: %v %v", credential, err)
	}
	if info, _ := os.Stat(filepath.Join(test.configDirectory(), "credential.json")); info.Mode().Perm() != 0o400 {
		t.Fatalf("the credential's mode: %v", info.Mode())
	}
	if !strings.Contains(test.file(t, "aws-config"), "credential_process = cat /fastploy/credential.json") {
		t.Fatal("the SDK does not read the credential file")
	}
	if test.listener == nil {
		t.Fatal("the proxy does not listen on wg0")
	}
}

func TestKeepsTheRegistryRunningAndAdoptsARenewedCredentialWithoutARestart(t *testing.T) {
	test := newTestRegistry(t)
	expires := test.now.Add(72 * time.Hour)
	test.keep(t, "sha256:1", document{registry: true, expiresAt: &expires})
	test.sync(t)
	test.sync(t)
	if len(test.containers.created) != 1 || test.containers.started != 1 {
		t.Fatalf("an unchanged registry was made again: %d, %d", len(test.containers.created), test.containers.started)
	}
	renewed := expires.Add(12 * time.Hour)
	test.keep(t, "sha256:2", document{registry: true, expiresAt: &renewed})
	test.sync(t)
	if len(test.containers.created) != 1 || test.containers.removed != 0 {
		t.Fatal("a renewed credential restarted the registry")
	}
	if !strings.Contains(test.file(t, "credential.json"), renewed.Format(time.RFC3339)) {
		t.Fatal("the renewed credential was not written")
	}
	// A registry that stopped is started again.
	test.containers.stop(ContainerID)
	test.sync(t)
	if test.containers.started != 2 || len(test.containers.created) != 1 {
		t.Fatalf("a stopped registry: started %d, created %d", test.containers.started, len(test.containers.created))
	}
}

func TestARegistryWhoseTaskStateIsUnknownIsNotStartedAgain(t *testing.T) {
	test := newTestRegistry(t)
	test.keep(t, "sha256:1", document{registry: true})
	test.sync(t)
	test.containers.mu.Lock()
	test.containers.containers[ContainerID].Task = fpruntime.TaskUnknown
	test.containers.mu.Unlock()
	test.sync(t)
	if test.containers.started != 1 || test.containers.removed != 0 {
		t.Fatalf("a registry that may serve was started again: started %d, removed %d", test.containers.started,
			test.containers.removed)
	}
}

func TestSetsTheRegistryUpAgainWhenAskedOrWhenABucketKeyChanges(t *testing.T) {
	test := newTestRegistry(t)
	test.keep(t, "sha256:1", document{registry: true})
	test.sync(t)
	at := "2026-12-08T13:00:00Z"
	test.keep(t, "sha256:2", document{registry: true, redeployedAt: &at})
	test.sync(t)
	if test.containers.removed != 1 || len(test.containers.created) != 2 {
		t.Fatalf("a redeploy: removed %d, created %d", test.containers.removed, len(test.containers.created))
	}
	// A bucket's own key never expires, so the SDK never reads it again: a new one makes a new container.
	test.keep(t, "sha256:3", document{registry: true, redeployedAt: &at, accessKey: "another-key"})
	test.sync(t)
	if test.containers.removed != 2 || len(test.containers.created) != 3 {
		t.Fatalf("a new bucket key: removed %d, created %d", test.containers.removed, len(test.containers.created))
	}
}

func TestRemovesTheRegistryOnceTheDocumentNoLongerRunsItHere(t *testing.T) {
	test := newTestRegistry(t)
	test.keep(t, "sha256:1", document{registry: true})
	test.sync(t)
	test.keep(t, "sha256:2", document{})
	test.sync(t)
	if test.containers.removed != 1 || test.listener != nil {
		t.Fatalf("removed %d, listening %v", test.containers.removed, test.listener != nil)
	}
	if _, err := os.Stat(test.Directory); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the configuration and credential stayed: %v", err)
	}
	if _, err := test.Key(); err == nil {
		t.Fatal("a Server without the registry has its key")
	}
}

// distribution is Distribution on its Unix socket, answering what it was sent.
func distribution(t *testing.T, test *testRegistry) *[]*http.Request {
	t.Helper()
	if err := os.MkdirAll(test.socketDirectory(), 0o700); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", filepath.Join(test.socketDirectory(), socketName))
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var seen []*http.Request
	server := &http.Server{Handler: http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		mu.Lock()
		seen = append(seen, request.Clone(context.Background()))
		mu.Unlock()
		body, _ := io.ReadAll(request.Body)
		response.Header().Set("Docker-Content-Digest", digest)
		_, _ = io.WriteString(response, "distribution "+request.Method+" "+request.URL.RequestURI()+" "+string(body))
	})}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return &seen
}

func call(handler http.Handler, method, target string, header http.Header, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, target, strings.NewReader(body))
	for name, values := range header {
		request.Header[name] = values
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder
}

func TestTheProxyChecksEveryRequestBeforeDistributionAndForwardsItWithoutTheCredential(t *testing.T) {
	test := newTestRegistry(t)
	expires := test.now.Add(72 * time.Hour)
	test.keep(t, "sha256:1", document{registry: true, expiresAt: &expires})
	seen := distribution(t, test)
	pulls := test.Proxy().Pulls()
	buildA := signed(buildUsername("app-a", test.now.Add(time.Hour)))

	answer := call(pulls, "GET", "http://10.192.0.5:5000/v2/app-b/manifests/build-1",
		http.Header{"Authorization": {pull}}, "")
	if answer.Code != http.StatusOK || answer.Body.String() != "distribution GET /v2/app-b/manifests/build-1 " {
		t.Fatalf("a pull: %d %s", answer.Code, answer.Body)
	}
	if len(*seen) != 1 || (*seen)[0].Header.Get("Authorization") != "" || (*seen)[0].Host != "10.192.0.5:5000" {
		t.Fatalf("Distribution saw %+v", (*seen)[0])
	}
	answer = call(pulls, "PUT", "http://10.192.0.5:5000/v2/app-a/manifests/buildcache",
		http.Header{"Authorization": {buildA}}, "manifest")
	if answer.Code != http.StatusOK || !strings.HasSuffix(answer.Body.String(), " manifest") {
		t.Fatalf("a build's push: %d %s", answer.Code, answer.Body)
	}

	answer = call(pulls, "GET", "http://10.192.0.5:5000/v2/", nil, "")
	if answer.Code != http.StatusUnauthorized || answer.Header().Get("WWW-Authenticate") != challenge ||
		!strings.Contains(answer.Body.String(), `"UNAUTHORIZED"`) {
		t.Fatalf("without a credential: %d %v %s", answer.Code, answer.Header(), answer.Body)
	}
	answer = call(pulls, "PUT", "http://10.192.0.5:5000/v2/app-b/manifests/build-2",
		http.Header{"Authorization": {buildA}}, "poisoned")
	if answer.Code != http.StatusForbidden {
		t.Fatalf("a build pushing another App's repository: %d %s", answer.Code, answer.Body)
	}
	answer = call(pulls, "GET", "http://10.192.0.5:5000/v2/_catalog", http.Header{"Authorization": {admin}}, "")
	if answer.Code != http.StatusForbidden {
		t.Fatalf("admin over wg0: %d", answer.Code)
	}
	if len(*seen) != 2 {
		t.Fatalf("Distribution saw %d requests, want the 2 allowed", len(*seen))
	}
}

// taggedImages is Distribution's tags: a manifest put under one is what it names from then on.
type taggedImages struct {
	mu   sync.Mutex
	tags map[string]string
	puts int
}

func (d *taggedImages) RoundTrip(request *http.Request) (*http.Response, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	answer := httptest.NewRecorder()
	switch request.Method {
	case http.MethodPut:
		body, err := io.ReadAll(request.Body)
		if err != nil {
			return nil, err
		}
		sum := sha256.Sum256(body)
		d.tags[request.URL.Path] = "sha256:" + hex.EncodeToString(sum[:])
		d.puts++
		answer.WriteHeader(http.StatusCreated)
	default:
		digest, ok := d.tags[request.URL.Path]
		if !ok {
			answer.WriteHeader(http.StatusNotFound)
			break
		}
		answer.Header().Set("Docker-Content-Digest", digest)
	}
	return answer.Result(), nil
}

func newTaggedProxy() (*Proxy, *taggedImages) {
	images := &taggedImages{tags: map[string]string{}}
	return &Proxy{Key: func() ([]byte, error) { return testKey, nil }, Upstream: images,
		Now: func() time.Time { return now }}, images
}

func TestABuildsTagNamesTheOneImageTheBuildPushed(t *testing.T) {
	proxy, images := newTaggedProxy()
	push := func(manifest string) *httptest.ResponseRecorder {
		return call(proxy.Pulls(), "PUT", "http://10.192.0.5:5000/v2/app-a/manifests/"+buildName,
			http.Header{"Authorization": {buildA}}, manifest)
	}
	if answer := push("image"); answer.Code != http.StatusCreated {
		t.Fatalf("the build's image: %d %s", answer.Code, answer.Body)
	}
	// BuildKit pushes again after an answer that got lost.
	if answer := push("image"); answer.Code != http.StatusCreated {
		t.Fatalf("the same image again: %d %s", answer.Code, answer.Body)
	}
	answer := push("another image")
	if answer.Code != http.StatusForbidden || !strings.Contains(answer.Body.String(), "pushed another image already") {
		t.Fatalf("another image: %d %s", answer.Code, answer.Body)
	}
	if images.puts != 2 {
		t.Fatalf("Distribution took %d manifests, want the image twice", images.puts)
	}
}

func TestOnlyOneOfTwoImagesPushedAtOnceGetsTheBuildsTag(t *testing.T) {
	proxy, _ := newTaggedProxy()
	codes := make(chan int, 2)
	for _, manifest := range []string{"one", "two"} {
		go func() {
			codes <- call(proxy.Pulls(), "PUT", "http://10.192.0.5:5000/v2/app-a/manifests/"+buildName,
				http.Header{"Authorization": {buildA}}, manifest).Code
		}()
	}
	if got := []int{<-codes, <-codes}; !slices.Contains(got, http.StatusCreated) ||
		!slices.Contains(got, http.StatusForbidden) {
		t.Fatalf("two images at once: %v", got)
	}
}

func TestRefusesABuildsManifestLargerThanARegistryTakes(t *testing.T) {
	proxy, images := newTaggedProxy()
	answer := call(proxy.Pulls(), "PUT", "http://10.192.0.5:5000/v2/app-a/manifests/"+buildName,
		http.Header{"Authorization": {buildA}}, strings.Repeat("x", maxManifestBytes+1))
	if answer.Code != http.StatusRequestEntityTooLarge || !strings.Contains(answer.Body.String(), "at most 4 MiB") ||
		images.puts != 0 {
		t.Fatalf("a manifest past the limit: %d %s", answer.Code, answer.Body)
	}
}

func TestABuildsCredentialEndsWithItsBuild(t *testing.T) {
	proxy, _ := newTaggedProxy()
	end := func(authorization string) int {
		return call(proxy.Pulls(), "DELETE", "http://10.192.0.5:5000"+fpruntime.BuildCredentialPath,
			http.Header{"Authorization": {authorization}}, "").Code
	}
	read := func(authorization string) int {
		return call(proxy.Pulls(), "GET", "http://10.192.0.5:5000/v2/", http.Header{"Authorization": {authorization}},
			"").Code
	}
	for _, other := range []string{"", pull, admin, basicOf(buildUsername("app-a", now.Add(time.Minute)), "wrong")} {
		if code := end(other); code != http.StatusUnauthorized {
			t.Fatalf("%q ended a build's credential: %d", other, code)
		}
	}
	if code := read(buildA); code == http.StatusUnauthorized {
		t.Fatal("the credential does not work while its build runs")
	}
	if code := end(buildA); code != http.StatusNoContent {
		t.Fatalf("the end: %d", code)
	}
	if code := read(buildA); code != http.StatusUnauthorized {
		t.Fatalf("after its build ended: %d", code)
	}
	if code := read(buildOf("app-b", time.Minute)); code == http.StatusUnauthorized {
		t.Fatal("another App's build lost its credential")
	}
}

// An Agent that crashes between the end of a build's credential and the build's report has the build run again: under
// the same tag, and with a credential that expires in the same second.
func TestABuildThatRunsAgainPushesAlthoughItsLostAttemptsCredentialEnded(t *testing.T) {
	proxy, images := newTaggedProxy()
	path := "/v2/app-a/manifests/" + buildName
	push := func(attempt int, manifest string) int {
		return call(proxy.Pulls(), "PUT", "http://10.192.0.5:5000"+path, http.Header{"Authorization": {
			signed(attemptUsername("app-a", attempt, now.Add(time.Minute)))}}, manifest).Code
	}
	if code := push(1, "lost"); code != http.StatusCreated {
		t.Fatalf("the first attempt: %d", code)
	}
	if code := call(proxy.Pulls(), "DELETE", "http://10.192.0.5:5000"+fpruntime.BuildCredentialPath, http.Header{
		"Authorization": {buildA}}, "").Code; code != http.StatusNoContent {
		t.Fatalf("the end: %d", code)
	}
	// The control plane takes the lost attempt's image off the tag before the build runs again.
	delete(images.tags, path)
	if code := push(2, "again"); code != http.StatusCreated {
		t.Fatalf("the second attempt: %d", code)
	}
	if code := push(1, "again"); code != http.StatusUnauthorized {
		t.Fatalf("the lost attempt's credential: %d", code)
	}
}

func TestTheControlPlaneReachesTheRegistryAsAdminThroughAgent80(t *testing.T) {
	test := newTestRegistry(t)
	adminHandler := test.Proxy().Admin()
	answer := call(adminHandler, "GET", "http://agent/v1/system/registry/v2/_catalog",
		http.Header{AdminHeader: {admin}}, "")
	if answer.Code != http.StatusNotFound || !strings.Contains(answer.Body.String(), "does not run the Compute's registry") {
		t.Fatalf("a Server without the registry: %d %s", answer.Code, answer.Body)
	}

	test.keep(t, "sha256:1", document{registry: true})
	seen := distribution(t, test)
	answer = call(adminHandler, "GET", "http://agent/v1/system/registry/v2/_catalog?n=100",
		http.Header{AdminHeader: {admin}}, "")
	if answer.Code != http.StatusOK || answer.Body.String() != "distribution GET /v2/_catalog?n=100 " ||
		(*seen)[0].Header.Get(AdminHeader) != "" {
		t.Fatalf("the catalog: %d %s", answer.Code, answer.Body)
	}
	for _, header := range []http.Header{{AdminHeader: {pull}}, {"Authorization": {admin}}} {
		if answer := call(adminHandler, "GET", "http://agent/v1/system/registry/v2/_catalog", header, ""); answer.Code ==
			http.StatusOK {
			t.Fatalf("%v reached the catalog", header)
		}
	}
	answer = call(adminHandler, "DELETE", "http://agent/v1/system/registry/v2/app-a/../app-b/manifests/"+digest,
		http.Header{AdminHeader: {admin}}, "")
	if answer.Code != http.StatusForbidden {
		t.Fatalf("an unclean path: %d", answer.Code)
	}
}

// A storage credential's expiry, end to end on the registry's side: with the control plane away past the credential's
// life, every request is refused with the sentence that names the credential, which a pulling Server shows.
func TestARegistryWhoseStorageCredentialExpiredSaysSoToEveryRequest(t *testing.T) {
	test := newTestRegistry(t)
	expires := test.now.Add(72 * time.Hour)
	test.keep(t, "sha256:1", document{registry: true, expiresAt: &expires})
	seen := distribution(t, test)
	test.now = expires.Add(time.Minute)

	answer := call(test.Proxy().Pulls(), "GET", "http://10.192.0.5:5000/v2/app-b/manifests/build-1",
		http.Header{"Authorization": {pull}}, "")
	var body struct {
		Errors []struct{ Code, Message string } `json:"errors"`
	}
	if err := json.Unmarshal(answer.Body.Bytes(), &body); err != nil || answer.Code != http.StatusServiceUnavailable ||
		body.Errors[0].Code != "UNAVAILABLE" ||
		!strings.HasPrefix(body.Errors[0].Message, "The image registry's storage credential expired at "+
			expires.Format(time.RFC3339)) {
		t.Fatalf("after the expiry: %d %s", answer.Code, answer.Body)
	}
	if len(*seen) != 0 {
		t.Fatal("Distribution was asked with an expired credential")
	}
	// Still unauthenticated first: the expiry is said only to a valid credential.
	if answer := call(test.Proxy().Pulls(), "GET", "http://10.192.0.5:5000/v2/", nil, ""); answer.Code !=
		http.StatusUnauthorized {
		t.Fatalf("without a credential after the expiry: %d", answer.Code)
	}
	// The registry itself keeps running on it: a fresh credential needs no restart.
	test.sync(t)
	if len(test.containers.created) != 1 {
		t.Fatal("the registry did not run on its expired credential")
	}
}

func TestCollectsUnusedLayersInTheRunningRegistry(t *testing.T) {
	test := newTestRegistry(t)
	finished := make(chan work.Outcome, 1)
	test.Finish = func(id string, outcome work.Outcome) error {
		if id != "w1" {
			t.Errorf("finished %q", id)
		}
		finished <- outcome
		return nil
	}
	collect := func(timeout int) (string, string, string) {
		outcome := test.Collect(context.Background(), v1.Work{ID: "w1"}, &v1.RegistryGC{TimeoutSeconds: timeout})
		if outcome.State == v1.ResultRunning {
			outcome = <-finished
		}
		return outcome.State, outcome.Output, outcome.Error
	}
	if state, _, message := collect(480); state != v1.ResultFailed || !strings.Contains(message, "does not run") {
		t.Fatalf("on a Server without the registry: %s %s", state, message)
	}
	test.keep(t, "sha256:1", document{registry: true})
	if state, _, message := collect(480); state != v1.ResultFailed || !strings.Contains(message, "not running") {
		t.Fatalf("before the registry runs: %s %s", state, message)
	}
	test.sync(t)
	test.containers.exec = func(_ context.Context, process fpruntime.ExecProcess) (int, error) {
		_, _ = io.WriteString(process.Stdout, "blob eligible for deletion: sha256:aa\n")
		return 0, nil
	}
	state, output, _ := collect(480)
	if state != v1.ResultSucceeded || !strings.Contains(output, "eligible for deletion") ||
		!slices.Equal(test.containers.commands[0],
			[]string{"registry", "garbage-collect", "--delete-untagged", "/fastploy/config.yml"}) {
		t.Fatalf("a collection: %s %q %v", state, output, test.containers.commands)
	}
	test.containers.exec = func(_ context.Context, process fpruntime.ExecProcess) (int, error) {
		_, _ = io.WriteString(process.Stderr, "s3aws: AccessDenied")
		return 1, nil
	}
	if state, _, message := collect(480); state != v1.ResultFailed || !strings.Contains(message, "AccessDenied") {
		t.Fatalf("a collection that failed: %s %s", state, message)
	}
	test.containers.exec = func(ctx context.Context, _ fpruntime.ExecProcess) (int, error) {
		<-ctx.Done()
		return 0, nil
	}
	if state, _, message := collect(1); state != v1.ResultFailed || !strings.Contains(message, "within 1s") {
		t.Fatalf("a collection past its limit: %s %s", state, message)
	}
	if state, _, _ := collect(0); state != v1.ResultFailed {
		t.Fatal("a collection without a limit ran")
	}
}

// A collection takes minutes on a full registry; the Agent runs one work item at a time, so a collection that held
// the call would hold a proxy's new password and a deployment's containers until it ended.
func TestACollectionDoesNotHoldTheServersOtherWork(t *testing.T) {
	test := newTestRegistry(t)
	test.keep(t, "sha256:1", document{registry: true})
	test.sync(t)
	release := make(chan struct{})
	test.containers.exec = func(ctx context.Context, _ fpruntime.ExecProcess) (int, error) {
		select {
		case <-release:
			return 0, nil
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	}
	finished := make(chan work.Outcome, 1)
	test.Finish = func(_ string, outcome work.Outcome) error {
		finished <- outcome
		return nil
	}
	if outcome := test.Collect(context.Background(), v1.Work{ID: "w1"}, &v1.RegistryGC{TimeoutSeconds: 480}); outcome.State != v1.ResultRunning {
		t.Fatalf("the collection was not handed over: %+v", outcome)
	}
	select {
	case outcome := <-finished:
		t.Fatalf("finished before the collection ended: %+v", outcome)
	default:
	}
	close(release)
	if outcome := <-finished; outcome.State != v1.ResultSucceeded {
		t.Fatalf("the collection's outcome: %+v", outcome)
	}

	// The Agent stops: the collection is killed and its item left to the next Agent, which answers it interrupted.
	ctx, stop := context.WithCancel(context.Background())
	test.containers.exec = func(ctx context.Context, _ fpruntime.ExecProcess) (int, error) {
		<-ctx.Done()
		return 0, ctx.Err()
	}
	if outcome := test.Collect(ctx, v1.Work{ID: "w2"}, &v1.RegistryGC{TimeoutSeconds: 480}); outcome.State != v1.ResultRunning {
		t.Fatalf("the second collection was not handed over: %+v", outcome)
	}
	stop()
	select {
	case outcome := <-finished:
		t.Fatalf("a collection the Agent's stop interrupted was finished: %+v", outcome)
	case <-time.After(200 * time.Millisecond):
	}
}
