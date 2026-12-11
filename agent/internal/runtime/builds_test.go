package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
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
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	buildWork     = "0a1b2c3d-0052-4000-8000-000000000052"
	buildKitImage = "docker.io/moby/buildkit:rootless@sha256:f68752a5a94acfcdad2d07867b7075601a421638e17fc5f28efc1c814d0c4f89"
	gitImage      = "docker.io/alpine/git@sha256:ce84fd6a057b4dc5cf5009da2dd832f1c6d096c1984bf50496cf3c256402264d"
	testDigest    = "sha256:9c1e0a9b7d3f2e4a6b8c0d1e2f3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c"
)

// buildRecorder holds what the builds told the work runner.
type buildRecorder struct {
	mu       sync.Mutex
	outcomes map[string]work.Outcome
	started  map[string]bool
}

func (r *buildRecorder) finish(id string, outcome work.Outcome) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.outcomes[id] = outcome
	return nil
}

func (r *buildRecorder) report(id string, data any) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := data.(v1.BuildResult); ok {
		r.started[id] = true
	}
	return nil
}

func (r *buildRecorder) outcome(id string) (work.Outcome, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	outcome, ok := r.outcomes[id]
	return outcome, ok
}

// sealedSecrets stands for secrets sealed to the Server: the tests' Open takes them as they are.
func sealedSecrets(t *testing.T, secrets v1.BuildSecrets) string {
	t.Helper()
	data, err := json.Marshal(secrets)
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(data)
}

func testSecrets() v1.BuildSecrets {
	return v1.BuildSecrets{
		Variables: []v1.Variable{{Name: "NPM_TOKEN", Value: "npm_secret_value"}},
		Git:       &v1.GitCredential{Username: new("x-access-token"), Password: new("ghs_token")},
		Registry:  v1.RegistryCredential{Host: "10.192.0.1:5000", Username: testBuildUser, Password: "pw"},
	}
}

const testBuildUser = "build/app-1/b0123456789ab/1/fp/1796132100"

// endedCredentials is the Compute's registry, which takes the end of a build's credential.
type endedCredentials struct {
	mu    sync.Mutex
	ended []string
}

func (r *endedCredentials) RoundTrip(request *http.Request) (*http.Response, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	username, _, _ := request.BasicAuth()
	r.ended = append(r.ended, request.Method+" "+request.URL.String()+" "+username)
	answer := httptest.NewRecorder()
	answer.WriteHeader(http.StatusNoContent)
	return answer.Result(), nil
}

func (r *endedCredentials) all() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.ended)
}

func testBuild(t *testing.T, id string, secrets v1.BuildSecrets) v1.BuildRun {
	memory := int64(6_000_000_000)
	return v1.BuildRun{ID: id, App: "app-1", Environment: "prod",
		Git:   v1.BuildGit{URL: "https://github.com/example/web.git", Branch: new("main"), Commit: strings.Repeat("a", 40)},
		Image: buildKitImage, GitImage: gitImage, Script: "exec buildctl-daemonless.sh build", Registry: "10.192.0.1:5000",
		Resources:      v1.BuildResources{CPULimitMillis: new(4000), CPUReservationMillis: new(500), MemoryLimitBytes: &memory},
		TimeoutSeconds: 600, Sealed: sealedSecrets(t, secrets)}
}

func newTestBuilds(t *testing.T, fake *fakeRuntime) (*Builds, *buildRecorder, context.Context) {
	t.Helper()
	recorder := &buildRecorder{outcomes: map[string]work.Outcome{}, started: map[string]bool{}}
	reconciler := newTestReconciler(t, fake)
	reconciler.Secrets = Secrets{Directory: t.TempDir()}
	builds := &Builds{Reconciler: reconciler, Directory: t.TempDir(), Finish: recorder.finish,
		Progress: recorder.report, Open: func(sealed []byte) ([]byte, error) { return sealed, nil },
		AppArmor: AppArmor{RestrictPath: filepath.Join(t.TempDir(), "unrestricted")}, Registry: &endedCredentials{}}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	return builds, recorder, ctx
}

func startBuild(t *testing.T, ctx context.Context, builds *Builds, run v1.BuildRun) {
	t.Helper()
	if outcome := builds.Run(ctx, v1.Work{ID: buildWork, Kind: v1.KindBuildRun}, &run); outcome.State != v1.ResultRunning {
		t.Fatalf("not handed over: %+v", outcome)
	}
}

// waitStep waits until the build's container of image runs, and answers how it was made.
func waitStep(t *testing.T, fake *fakeRuntime, id, image string) Create {
	t.Helper()
	eventually(t, "the step "+image+" runs", func() bool {
		c, ok := fake.container(id)
		return ok && c.task == TaskRunning && c.create.Spec.Image == image
	})
	c, _ := fake.container(id)
	return c.create
}

func waitBuildOutcome(t *testing.T, recorder *buildRecorder) work.Outcome {
	t.Helper()
	eventually(t, "the build finishes its item", func() bool { _, ok := recorder.outcome(buildWork); return ok })
	outcome, _ := recorder.outcome(buildWork)
	return outcome
}

func mountAt(create Create, destination string) (Mount, bool) {
	for _, mount := range create.Mounts {
		if mount.Destination == destination {
			return mount, true
		}
	}
	return Mount{}, false
}

func writeMetadata(t *testing.T, builds *Builds, id, body string) {
	t.Helper()
	path := filepath.Join(builds.workspace(id), "workspace", BuildMetadataFile)
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestABuildClonesWithTheGitCredentialAloneThenBuildsUnconfinedWithTheVariablesAndAnswersTheDigest(t *testing.T) {
	fake := newFakeRuntime()
	builds, recorder, ctx := newTestBuilds(t, fake)
	startBuild(t, ctx, builds, testBuild(t, "b0123456789ab", testSecrets()))

	clone := waitStep(t, fake, "b0123456789ab", gitImage)
	if clone.Unconfined || clone.Labels[LabelRole] != v1.RoleBuild || clone.Labels[LabelBuild] != "b0123456789ab" ||
		clone.Labels[LabelApp] != "app-1" || clone.Labels[LabelEnvironment] != "prod" ||
		clone.Priority != v1.PriorityBuild {
		t.Fatalf("the clone's container %+v", clone)
	}
	git, ok := mountAt(clone, buildGitPath)
	if !ok || git.Volume {
		t.Fatalf("the clone has no read-only Git credential: %+v", clone.Mounts)
	}
	if !slices.Contains(clone.Env, "GIT_COMMIT="+strings.Repeat("a", 40)) || !slices.Contains(clone.Env, "GIT_BRANCH=main") ||
		!slices.Contains(clone.Env, "GIT_URL=https://github.com/example/web.git") {
		t.Fatalf("the clone's variables %v", clone.Env)
	}
	for _, variable := range clone.Env {
		if strings.Contains(variable, "ghs_token") || strings.Contains(variable, "npm_secret_value") {
			t.Fatalf("a secret is in the clone's environment: %v", clone.Env)
		}
	}
	for name, want := range map[string]string{"username": "x-access-token", "password": "ghs_token"} {
		data, err := os.ReadFile(filepath.Join(git.Source, name))
		if err != nil || string(data) != want {
			t.Fatalf("the Git credential's %s: %q %v", name, data, err)
		}
	}
	eventually(t, "the start is reported", func() bool {
		recorder.mu.Lock()
		defer recorder.mu.Unlock()
		return recorder.started[buildWork]
	})
	fake.exitTask("b0123456789ab", 0, false)

	step := waitStep(t, fake, "b0123456789ab", buildKitImage)
	if !step.Unconfined || step.Labels[LabelRole] != v1.RoleBuild || step.Spec.User == nil || step.Spec.User.UID != buildUID ||
		*step.Spec.Resources.MemoryLimitBytes != 6_000_000_000 || *step.Spec.Resources.CPULimitMillis != 4000 ||
		*step.Spec.Resources.PidsLimit != buildPids || (*step.Spec.Command)[2] != "exec buildctl-daemonless.sh build" {
		t.Fatalf("BuildKit's container %+v", step)
	}
	if _, ok := mountAt(step, buildGitPath); ok {
		t.Fatal("the Git credential reaches BuildKit")
	}
	variables, ok := mountAt(step, BuildVariablesPath)
	if !ok || variables.Volume {
		t.Fatalf("BuildKit has no read-only variables: %+v", step.Mounts)
	}
	data, err := os.ReadFile(filepath.Join(variables.Source, "NPM_TOKEN"))
	info, statErr := os.Stat(filepath.Join(variables.Source, "NPM_TOKEN"))
	if err != nil || string(data) != "npm_secret_value" || statErr != nil || info.Mode().Perm() != 0o400 {
		t.Fatalf("the variable's file: %q %v %v", data, err, info)
	}
	docker, _ := mountAt(step, buildHome+"/.docker")
	config, err := os.ReadFile(filepath.Join(docker.Source, "config.json"))
	auth := base64.StdEncoding.EncodeToString([]byte(testBuildUser + ":pw"))
	if err != nil || !strings.Contains(string(config), `"10.192.0.1:5000":{"auth":"`+auth+`"}`) {
		t.Fatalf("the registry login %s %v", config, err)
	}
	toml, _ := mountAt(step, buildHome+"/.config/buildkit")
	if data, err := os.ReadFile(filepath.Join(toml.Source, "buildkitd.toml")); err != nil ||
		!strings.HasPrefix(string(data), "[registry.\"10.192.0.1:5000\"]\n  http = true\n") ||
		!strings.Contains(string(data), "allowedRepositories = [\"docker.io/docker/dockerfile\"") {
		t.Fatalf("buildkitd.toml %q %v", data, err)
	}
	if ended := builds.Registry.(*endedCredentials).all(); len(ended) != 0 {
		t.Fatalf("the registry credential ended while BuildKit runs: %v", ended)
	}
	for _, destination := range []string{BuildWorkspacePath, buildHome + "/.local/share/buildkit"} {
		if mount, ok := mountAt(step, destination); !ok || !mount.Volume {
			t.Fatalf("%s is not written: %+v", destination, step.Mounts)
		}
	}
	writeRun(t, builds.Reconciler.Logs, "b0123456789ab", time.Now(), "#1 pushing manifest", "#1 DONE")
	writeMetadata(t, builds, "b0123456789ab", `{"containerimage.digest":"`+testDigest+`"}`)
	fake.exitTask("b0123456789ab", 0, false)

	outcome := waitBuildOutcome(t, recorder)
	data2 := outcome.Data.(v1.BuildResult)
	if outcome.State != v1.ResultSucceeded || data2.Digest == nil || *data2.Digest != testDigest ||
		outcome.Output != "" {
		t.Fatalf("%+v %+v", outcome, data2)
	}
	if ended := builds.Registry.(*endedCredentials).all(); !slices.Equal(ended,
		[]string{"DELETE http://10.192.0.1:5000" + BuildCredentialPath + " " + testBuildUser}) {
		t.Fatalf("the registry credential was not ended: %v", ended)
	}
	for _, gone := range []string{builds.workspace("b0123456789ab"), builds.tmpfs("b0123456789ab")} {
		if _, err := os.Stat(gone); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s was kept: %v", gone, err)
		}
	}
	if _, ok := fake.container("b0123456789ab"); ok {
		t.Fatal("the container was kept")
	}
	if meta, ok := builds.readMeta("b0123456789ab"); !ok || meta.FinishedAt == nil || meta.Environment != "prod" {
		t.Fatalf("the log's meta %+v", meta)
	}
}

func TestABuildIsPreparedWithItsVariablesAndWithoutTheRegistryCredential(t *testing.T) {
	fake := newFakeRuntime()
	builds, recorder, ctx := newTestBuilds(t, fake)
	run := testBuild(t, "b0123456789ab", testSecrets())
	run.Prepare = new("railpack prepare")
	startBuild(t, ctx, builds, run)
	waitStep(t, fake, "b0123456789ab", gitImage)
	fake.exitTask("b0123456789ab", 0, false)

	prepare := waitStep(t, fake, "b0123456789ab", buildKitImage)
	if prepare.Unconfined || (*prepare.Spec.Command)[2] != "railpack prepare" ||
		prepare.Spec.User == nil || prepare.Spec.User.UID != buildUID {
		t.Fatalf("the preparation's container %+v", prepare)
	}
	var mounted []string
	for _, mount := range prepare.Mounts {
		mounted = append(mounted, mount.Destination)
	}
	if !slices.Equal(mounted, []string{BuildWorkspacePath, BuildVariablesPath}) {
		t.Fatalf("the preparation sees %v", mounted)
	}
	// What it leaves where BuildKit names the image is not BuildKit's word.
	writeMetadata(t, builds, "b0123456789ab", `{"containerimage.digest":"`+testDigest+`"}`)
	fake.exitTask("b0123456789ab", 0, false)
	eventually(t, "BuildKit runs", func() bool {
		c, ok := fake.container("b0123456789ab")
		return ok && c.task == TaskRunning && (*c.create.Spec.Command)[2] == run.Script
	})
	fake.exitTask("b0123456789ab", 0, false)
	if outcome := waitBuildOutcome(t, recorder); outcome.State != v1.ResultFailed ||
		!strings.HasPrefix(outcome.Error, "BuildKit wrote no metadata file") {
		t.Fatalf("%+v", outcome)
	}
}

func TestABuildWhosePreparationFailsNeverRunsBuildKit(t *testing.T) {
	fake := newFakeRuntime()
	builds, recorder, ctx := newTestBuilds(t, fake)
	run := testBuild(t, "b0123456789ab", testSecrets())
	run.Prepare = new("railpack prepare")
	startBuild(t, ctx, builds, run)
	waitStep(t, fake, "b0123456789ab", gitImage)
	fake.exitTask("b0123456789ab", 0, false)
	waitStep(t, fake, "b0123456789ab", buildKitImage)
	fake.exitTask("b0123456789ab", 1, false)
	outcome := waitBuildOutcome(t, recorder)
	if data := outcome.Data.(v1.BuildResult); outcome.State != v1.ResultFailed || data.Step == nil ||
		*data.Step != v1.BuildStepBuild || outcome.Error != "The build exited with code 1." {
		t.Fatalf("%+v %+v", outcome, data)
	}
	if count := fake.count("create b0123456789ab"); count != 2 {
		t.Fatalf("%d containers ran, want the clone and the preparation", count)
	}
}

func TestABuildWithoutAGitCredentialMountsNoneAndAnSSHKeyGoesWithItsHostKeys(t *testing.T) {
	for name, git := range map[string]*v1.GitCredential{
		"public": nil,
		"ssh":    {PrivateKey: new("-----BEGIN OPENSSH PRIVATE KEY-----"), KnownHosts: new("github.com ssh-ed25519 AAAA")},
	} {
		t.Run(name, func(t *testing.T) {
			fake := newFakeRuntime()
			builds, _, ctx := newTestBuilds(t, fake)
			secrets := testSecrets()
			secrets.Git = git
			startBuild(t, ctx, builds, testBuild(t, "b0123456789ab", secrets))
			clone := waitStep(t, fake, "b0123456789ab", gitImage)
			mount, ok := mountAt(clone, buildGitPath)
			if git == nil {
				if ok {
					t.Fatal("a public repository's clone mounts a credential")
				}
				return
			}
			key, err := os.ReadFile(filepath.Join(mount.Source, "key"))
			known, knownErr := os.ReadFile(filepath.Join(mount.Source, "known_hosts"))
			if !ok || err != nil || knownErr != nil || string(key) != *git.PrivateKey || string(known) != *git.KnownHosts {
				t.Fatalf("the SSH credential %q %q %v %v", key, known, err, knownErr)
			}
			if _, err := os.Stat(filepath.Join(mount.Source, "username")); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("an SSH clone has an HTTPS login")
			}
		})
	}
}

func TestABuildThatFailsSaysWhichStepAndWhy(t *testing.T) {
	for name, tc := range map[string]struct {
		cloneCode, buildCode int
		oom                  bool
		metadata             string
		step                 string
		error                string
	}{
		"clone":       {cloneCode: 128, step: v1.BuildStepClone, error: "The clone exited with code 128."},
		"build":       {buildCode: 1, step: v1.BuildStepBuild, error: "The build exited with code 1."},
		"memory":      {buildCode: 137, oom: true, step: v1.BuildStepBuild, error: "The build ran out of memory (exit code 137)."},
		"no metadata": {error: "BuildKit wrote no metadata file, so the image's digest is unknown"},
		"no digest":   {metadata: `{"containerimage.digest":"latest"}`, error: "BuildKit's metadata file names no image digest"},
	} {
		t.Run(name, func(t *testing.T) {
			fake := newFakeRuntime()
			builds, recorder, ctx := newTestBuilds(t, fake)
			startBuild(t, ctx, builds, testBuild(t, "b0123456789ab", testSecrets()))
			waitStep(t, fake, "b0123456789ab", gitImage)
			fake.exitTask("b0123456789ab", tc.cloneCode, false)
			if tc.cloneCode == 0 {
				waitStep(t, fake, "b0123456789ab", buildKitImage)
				if tc.metadata != "" {
					writeMetadata(t, builds, "b0123456789ab", tc.metadata)
				}
				fake.exitTask("b0123456789ab", tc.buildCode, tc.oom)
			}
			outcome := waitBuildOutcome(t, recorder)
			data := outcome.Data.(v1.BuildResult)
			if outcome.State != v1.ResultFailed || !strings.HasPrefix(outcome.Error, tc.error) || data.Digest != nil ||
				data.OOMKilled != tc.oom || (tc.step != "" && (data.Step == nil || *data.Step != tc.step)) {
				t.Fatalf("%+v %+v", outcome, data)
			}
			if tc.step == v1.BuildStepClone && fake.count("pull "+buildKitImage) != 0 {
				t.Fatal("BuildKit ran after a failed clone")
			}
		})
	}
}

func TestACancelOrTheTimeoutStopsTheBuild(t *testing.T) {
	for name, timeout := range map[string]int{"cancel": 600, "timeout": 1} {
		t.Run(name, func(t *testing.T) {
			fake := newFakeRuntime()
			builds, recorder, ctx := newTestBuilds(t, fake)
			run := testBuild(t, "b0123456789ab", testSecrets())
			run.TimeoutSeconds = timeout
			startBuild(t, ctx, builds, run)
			waitStep(t, fake, "b0123456789ab", gitImage)
			if name == "cancel" {
				fake.exitTask("b0123456789ab", 0, false)
				waitStep(t, fake, "b0123456789ab", buildKitImage)
				cancelled := builds.Cancel(ctx, v1.Work{ID: "c", Kind: v1.KindBuildCancel},
					&v1.BuildCancel{ID: "b0123456789ab"})
				if cancelled.State != v1.ResultSucceeded || cancelled.Output != "The build b0123456789ab is being stopped." {
					t.Fatalf("%+v", cancelled)
				}
			}
			outcome := waitBuildOutcome(t, recorder)
			data := outcome.Data.(v1.BuildResult)
			if outcome.State != v1.ResultFailed || data.Cancelled != (name == "cancel") || data.TimedOut != (name == "timeout") {
				t.Fatalf("%+v %+v", outcome, data)
			}
			if fake.count("signal b0123456789ab SIGTERM") == 0 {
				t.Fatalf("the build was not stopped with SIGTERM: %v", fake.called())
			}
			again := builds.Cancel(ctx, v1.Work{ID: "c", Kind: v1.KindBuildCancel}, &v1.BuildCancel{ID: "b0123456789ab"})
			if again.Output != "The build b0123456789ab does not run on this Server." {
				t.Fatalf("an ended build's cancel %+v", again)
			}
		})
	}
}

func TestABuildThatCannotStartFailsWithTheReason(t *testing.T) {
	fake := newFakeRuntime()
	builds, recorder, ctx := newTestBuilds(t, fake)
	builds.Open = func([]byte) ([]byte, error) { return nil, errors.New("no identity") }
	startBuild(t, ctx, builds, testBuild(t, "b0123456789ab", testSecrets()))
	outcome := waitBuildOutcome(t, recorder)
	if outcome.State != v1.ResultFailed ||
		outcome.Error != "The build's secrets could not be opened with this Server's key: no identity" {
		t.Fatalf("%+v", outcome)
	}

	fake = newFakeRuntime()
	fake.pullErr = errors.New("unreachable")
	builds, recorder, ctx = newTestBuilds(t, fake)
	startBuild(t, ctx, builds, testBuild(t, "b0123456789ab", testSecrets()))
	outcome = waitBuildOutcome(t, recorder)
	if outcome.State != v1.ResultFailed || !strings.HasPrefix(outcome.Error, "The clone: the image "+gitImage) {
		t.Fatalf("%+v", outcome)
	}
}

func TestABuildIsRefusedWhenItsPayloadCannotRun(t *testing.T) {
	for name, change := range map[string]func(*v1.BuildRun){
		"id":       func(run *v1.BuildRun) { run.ID = "t0123456789ab" },
		"app":      func(run *v1.BuildRun) { run.App = "" },
		"url":      func(run *v1.BuildRun) { run.Git.URL = "file:///etc" },
		"commit":   func(run *v1.BuildRun) { run.Git.Commit = "main" },
		"tag":      func(run *v1.BuildRun) { run.Image = "moby/buildkit:rootless" },
		"script":   func(run *v1.BuildRun) { run.Script = "" },
		"prepare":  func(run *v1.BuildRun) { run.Prepare = new("") },
		"registry": func(run *v1.BuildRun) { run.Registry = "registry.fastploy.internal" },
		"timeout":  func(run *v1.BuildRun) { run.TimeoutSeconds = maxBuildSeconds + 1 },
		"sealed":   func(run *v1.BuildRun) { run.Sealed = "" },
	} {
		t.Run(name, func(t *testing.T) {
			run := testBuild(t, "b0123456789ab", testSecrets())
			change(&run)
			if err := ValidateBuild(run); err == nil {
				t.Fatal("accepted")
			}
		})
	}
	if err := ValidateBuild(testBuild(t, "b0123456789ab", testSecrets())); err != nil {
		t.Fatal(err)
	}
	fake := newFakeRuntime()
	builds, _, ctx := newTestBuilds(t, fake)
	run := testBuild(t, "b0123456789ab", testSecrets())
	run.Git.Commit = "main"
	if outcome := builds.Run(ctx, v1.Work{ID: buildWork}, &run); outcome.State != v1.ResultFailed {
		t.Fatalf("%+v", outcome)
	}
	secrets := testSecrets()
	secrets.Variables = []v1.Variable{{Name: "../escape", Value: "x"}}
	if _, err := (&Builds{Open: func(b []byte) ([]byte, error) { return b, nil }}).openSecrets(
		sealedSecrets(t, secrets)); err == nil {
		t.Fatal("a variable name that leaves its directory was accepted")
	}
}

func TestAnAgentRemovesWhatAPreviousAgentsBuildsLeft(t *testing.T) {
	fake := newFakeRuntime()
	builds, _, ctx := newTestBuilds(t, fake)
	run := testBuild(t, "b0123456789ab", testSecrets())
	if err := builds.prepare(run, testSecrets()); err != nil {
		t.Fatal(err)
	}
	if err := builds.writeMeta(run, nil); err != nil {
		t.Fatal(err)
	}
	fake.adopt("b0123456789ab", map[string]string{LabelBuild: "b0123456789ab"}, TaskRunning)
	if err := os.MkdirAll(filepath.Join(builds.Directory, "not-a-build"), 0o700); err != nil {
		t.Fatal(err)
	}
	builds.Resume(ctx)
	if _, ok := fake.container("b0123456789ab"); ok {
		t.Fatal("the container was left")
	}
	for _, gone := range []string{builds.workspace("b0123456789ab"), builds.tmpfs("b0123456789ab")} {
		if _, err := os.Stat(gone); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("%s was left: %v", gone, err)
		}
	}
	if _, err := os.Stat(filepath.Join(builds.Directory, "not-a-build")); err != nil {
		t.Fatal("a directory that is no build's was removed")
	}
	_, done, ok := builds.lookup("b0123456789ab")
	if !ok || !closed(done) {
		t.Fatal("the left build's log does not read as ended")
	}
}

func TestABuildsLogIsServedToItsEnvironmentOnly(t *testing.T) {
	fake := newFakeRuntime()
	builds, recorder, ctx := newTestBuilds(t, fake)
	streams := &Streams{Reconciler: builds.Reconciler, Builds: builds}
	startBuild(t, ctx, builds, testBuild(t, "b0123456789ab", testSecrets()))
	waitStep(t, fake, "b0123456789ab", gitImage)
	writeRun(t, builds.Reconciler.Logs, "b0123456789ab", time.Now(), "Cloning", "Checked out")
	fake.exitTask("b0123456789ab", 7, false)
	waitBuildOutcome(t, recorder)
	for path, want := range map[string]int{
		"builds/b0123456789ab/logs?environment=prod&follow=true": http.StatusOK,
		"builds/b0123456789ab/logs?environment=preview":          http.StatusForbidden,
		"builds/b0000000000ff/logs?environment=prod":             http.StatusNotFound,
		"builds/b0123456789ab/exec":                              http.StatusNotFound,
	} {
		response := httptest.NewRecorder()
		streams.ServeHTTP(response, httptest.NewRequest(http.MethodGet, Prefix+path, nil))
		if response.Code != want {
			t.Fatalf("%s: %d %s", path, response.Code, response.Body)
		}
		if want == http.StatusOK && !strings.Contains(response.Body.String(), "Checked out") {
			t.Fatalf("the log %s", response.Body)
		}
	}
}
