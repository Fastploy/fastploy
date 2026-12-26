package runtime

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// LabelBuild is the build's ID, on each of its containers: the clone's, then BuildKit's, which share the build's ID,
// so the build has one log.
const LabelBuild = "fastploy.com/build"

// Where a build's files are in its containers. The control plane's script names the same paths
// (src/server/builds/build-script.utils.ts).
const (
	// BuildWorkspacePath is the build's workspace, read and written: the clone in source/, Railpack's plan, and the
	// metadata file BuildKit writes the image's digest to.
	BuildWorkspacePath = "/workspace"
	// BuildVariablesPath holds one file per build variable, read-only on tmpfs, which BuildKit reads as secrets.
	BuildVariablesPath = "/build-variables"
	// BuildMetadataFile is where `buildctl --metadata-file` writes, in the workspace.
	BuildMetadataFile = "metadata.json"
	buildHome         = "/home/user"
	// buildGitPath holds the Git credential, read-only on tmpfs, in the clone's container only.
	buildGitPath = "/fastploy/git"
	// BuildCredentialPath is where the registry's proxy ends a build's credential on DELETE.
	BuildCredentialPath = "/v1/build-credential"
)

const (
	// buildUID is BuildKit's rootless user, and the clone's, which owns the workspace.
	buildUID = 1000
	// maxBuildSeconds bounds a build's timeout: four hours.
	maxBuildSeconds = 4 * 60 * 60
	// buildPids is a build's pids.max: installs and compilers start many processes.
	buildPids = 16384
	// buildStopWait is how long a build has to stop after SIGTERM before it is killed.
	buildStopWait = 10 * time.Second
	// buildMeta is the file beside a build's log that says whose it is and when it ended; it holds no secret.
	buildMeta = "build.json"
	// buildPasswd names the build's user for the clone, as SSH needs.
	buildPasswd = "root:x:0:0:root:/root:/bin/sh\nuser:x:1000:1000:user:/tmp:/bin/sh\n"
	// maxScriptBytes bounds each script a build runs.
	maxScriptBytes = 256 << 10
	// endCredentialWait is how long the registry has to end a build's credential, which expires by itself otherwise.
	endCredentialWait = 10 * time.Second
)

// buildkitConfig is BuildKit's configuration for the registry's address. A frontend of the repository's choice
// (`# syntax=`) could import a layer cache of its own making, which the App's later builds would then run, so BuildKit
// runs only Docker's and Railpack's.
const buildkitConfig = `[registry.%q]
  http = true
[frontend."gateway.v0"]
  allowedRepositories = ["docker.io/docker/dockerfile", "docker.io/docker/dockerfile-upstream", "ghcr.io/railwayapp/railpack-frontend"]
`

var (
	buildID     = regexp.MustCompile(`^b[0-9a-f]{12}$`)
	gitCommit   = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)
	imageDigest = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	registryAt  = regexp.MustCompile(`^[A-Za-z0-9.-]+:[0-9]{1,5}$`)
	// variableName is a name BuildKit takes as a secret's id and a file name may hold.
	variableName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

// cloneScript clones the repository into the workspace as the build's user: the branch first, shallow, then the
// commit itself when the branch's tip moved on, and leaves no .git behind, which would change every build's context
// and lose the cache. The URL, branch and commit are variables, never script text; a credential is read from files.
const cloneScript = `set -eu
source="$WORKSPACE/source"
rm -rf "$source"
if [ -f /fastploy/git/username ]; then
  cat > /tmp/git-askpass <<'EOF'
#!/bin/sh
case "$1" in
  *Username*) cat /fastploy/git/username ;;
  *) cat /fastploy/git/password ;;
esac
EOF
  chmod 700 /tmp/git-askpass
  export GIT_ASKPASS=/tmp/git-askpass GIT_TERMINAL_PROMPT=0
fi
if [ -f /fastploy/git/key ]; then
  export GIT_SSH_COMMAND="ssh -i /fastploy/git/key -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o UserKnownHostsFile=/fastploy/git/known_hosts"
fi
echo "Cloning $GIT_URL at $GIT_COMMIT"
if [ -n "${GIT_BRANCH:-}" ]; then
  git -c http.followRedirects=false clone --quiet --depth 1 --single-branch --branch "$GIT_BRANCH" "$GIT_URL" "$source"
else
  git -c http.followRedirects=false clone --quiet --depth 1 "$GIT_URL" "$source"
fi
cd "$source"
if ! git cat-file -e "$GIT_COMMIT^{commit}" 2>/dev/null; then
  git -c http.followRedirects=false fetch --quiet --depth 1 origin "$GIT_COMMIT"
fi
git -c advice.detachedHead=false checkout --quiet --detach "$GIT_COMMIT"
echo "Checked out $(git rev-parse HEAD)"
rm -rf "$source/.git"
`

// Builds runs build.run's builds: for each, the Agent clones the repository in a container of its own, holding the Git
// credential, prepares an automatic build in another, holding the build variables, then runs the control plane's script
// in a fresh rootless BuildKit container, holding the build variables and the registry credential, all with the build's
// identity in the Traffic rules (the internet and the Compute's registry only). Its executor hands each item over to a
// goroutine of its own and finishes it with Finish. A build does not outlive the Agent: an Agent that stops leaves the
// item to fail as interrupted, which the control plane's queue builds again, and the next Agent removes what it left
// (Resume).
type Builds struct {
	Reconciler *Reconciler
	// Directory holds each build's workspace and BuildKit's state, /var/lib/fastploy/builds/<id>.
	Directory string
	// Open decrypts what was sealed to the Server's key.
	Open func(sealed []byte) ([]byte, error)
	// Finish ends a handed-over item (work.Runner.Finish); Progress sends its data while it runs.
	Finish   func(workID string, outcome work.Outcome) error
	Progress func(workID string, data any) error
	// AppArmor gives BuildKit's container the profile its user namespace needs where AppArmor restricts them.
	AppArmor AppArmor
	// Registry reaches the Compute's registry to end a build's credential; http.DefaultTransport when nil.
	Registry http.RoundTripper

	mu     sync.Mutex
	builds map[string]*runningBuild
}

// SystemBuildsDirectory is the running Server's.
const SystemBuildsDirectory = "/var/lib/fastploy/builds"

// runningBuild is one build this Agent runs or ran.
type runningBuild struct {
	workID    string
	run       v1.BuildRun
	ctx       context.Context
	stop      context.CancelFunc
	cancel    chan struct{}
	cancelled bool
	done      chan struct{}
	ended     time.Time
}

type buildMetaFile struct {
	App         string     `json:"app"`
	Environment string     `json:"environment"`
	FinishedAt  *time.Time `json:"finishedAt"`
}

// stepEnd is how one of a build's containers ended: its exit, nil when unknown, and whether its deadline or a cancel
// stopped it.
type stepEnd struct {
	exit      *Exit
	timedOut  bool
	cancelled bool
}

func (b *Builds) now() time.Time {
	if b.Reconciler.Now != nil {
		return b.Reconciler.Now()
	}
	return time.Now()
}

// ValidateBuild refuses a build the Agent cannot run as written.
func ValidateBuild(run v1.BuildRun) error {
	checks := []struct {
		ok      bool
		message string
	}{
		{buildID.MatchString(run.ID), fmt.Sprintf("the build ID %q is not b and 12 hexadecimal digits", run.ID)},
		{run.App != "" && run.Environment != "", "a build names its App and Environment"},
		{strings.HasPrefix(run.Git.URL, "https://") || strings.HasPrefix(run.Git.URL, "ssh://") ||
			strings.Contains(run.Git.URL, "@"), fmt.Sprintf("%q is not a Git URL a build clones", run.Git.URL)},
		{gitCommit.MatchString(run.Git.Commit), fmt.Sprintf("%q is not a commit", run.Git.Commit)},
		{byDigest.MatchString(run.Image) && byDigest.MatchString(run.GitImage), "a build's images are pinned to digests"},
		{run.Script != "" && len(run.Script) <= maxScriptBytes, "a build's script is 1 byte to 256 KiB"},
		{run.Prepare == nil || (*run.Prepare != "" && len(*run.Prepare) <= maxScriptBytes),
			"a build's prepare script is 1 byte to 256 KiB"},
		{registryAt.MatchString(run.Registry), fmt.Sprintf("%q is not the registry's address and port", run.Registry)},
		{run.TimeoutSeconds >= 1 && run.TimeoutSeconds <= maxBuildSeconds,
			fmt.Sprintf("the timeout %d is not 1 to %d seconds", run.TimeoutSeconds, maxBuildSeconds)},
		{run.Sealed != "", "a build carries its sealed secrets"},
	}
	for _, check := range checks {
		if !check.ok {
			return errors.New(check.message)
		}
	}
	return nil
}

// Run is the build.run executor: it checks the build and starts it in the background, handing the item over.
func (b *Builds) Run(ctx context.Context, item v1.Work, payload any) work.Outcome {
	run := *payload.(*v1.BuildRun)
	if err := ValidateBuild(run); err != nil {
		return work.Failed(err)
	}
	current, err := b.add(ctx, item.ID, run)
	if err != nil {
		return work.Failed(err)
	}
	go b.build(current)
	return work.Outcome{State: v1.ResultRunning}
}

func (b *Builds) add(parent context.Context, workID string, run v1.BuildRun) (*runningBuild, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.builds == nil {
		b.builds = map[string]*runningBuild{}
	}
	if existing, ok := b.builds[run.ID]; ok && existing.ended.IsZero() {
		return nil, fmt.Errorf("the build %s already runs on this Server", run.ID)
	}
	ctx, stop := context.WithCancel(parent)
	current := &runningBuild{workID: workID, run: run, ctx: ctx, stop: stop, cancel: make(chan struct{}),
		done: make(chan struct{})}
	b.builds[run.ID] = current
	return current, nil
}

// Cancel is the build.cancel executor: it stops the build without waiting for it; an unknown or ended build is no
// error.
func (b *Builds) Cancel(_ context.Context, _ v1.Work, payload any) work.Outcome {
	id := payload.(*v1.BuildCancel).ID
	b.mu.Lock()
	current, ok := b.builds[id]
	running := ok && current.ended.IsZero()
	if running && !current.cancelled {
		current.cancelled = true
		close(current.cancel)
	}
	b.mu.Unlock()
	if !running {
		return work.Outcome{State: v1.ResultSucceeded, Output: fmt.Sprintf("The build %s does not run on this Server.", id)}
	}
	return work.Outcome{State: v1.ResultSucceeded, Output: fmt.Sprintf("The build %s is being stopped.", id)}
}

// build runs a build to its end and finishes its item, unless the Agent stops meanwhile.
func (b *Builds) build(current *runningBuild) {
	deadline := b.now().Add(seconds(current.run.TimeoutSeconds))
	outcome, err := b.steps(current, deadline)
	if current.ctx.Err() != nil && !b.isCancelled(current) {
		// The Agent stops: the item fails as interrupted when the next one starts, which removes what is left.
		return
	}
	if err != nil {
		outcome = work.Outcome{State: v1.ResultFailed, Error: capitalized(err.Error()), Data: v1.BuildResult{
			Cancelled: b.isCancelled(current)}}
		if b.isCancelled(current) {
			outcome.Error = "The build was cancelled."
		}
	}
	b.finish(current, outcome)
}

// steps makes the build's files, clones, prepares and builds: the outcome once a step ended, or an error when one could
// not run.
func (b *Builds) steps(current *runningBuild, deadline time.Time) (work.Outcome, error) {
	run := current.run
	secrets, err := b.openSecrets(run.Sealed)
	if err != nil {
		return work.Outcome{}, err
	}
	if err := b.prepare(run, secrets); err != nil {
		return work.Outcome{}, err
	}
	if err := b.Reconciler.Logs.NewRun(run.ID); err != nil {
		return work.Outcome{}, fmt.Errorf("the build's log: %w", err)
	}
	if err := b.writeMeta(run, nil); err != nil {
		return work.Outcome{}, fmt.Errorf("the build's log: %w", err)
	}
	b.started(current)
	end, err := b.step(current, b.cloneContainer(run, secrets), deadline)
	if err != nil {
		return work.Outcome{}, fmt.Errorf("the clone: %w", err)
	}
	if outcome, failed := b.failed(current, v1.BuildStepClone, end); failed {
		return outcome, nil
	}
	if run.Prepare != nil {
		end, err = b.step(current, b.prepareContainer(run), deadline)
		if err != nil {
			return work.Outcome{}, fmt.Errorf("the build's preparation: %w", err)
		}
		if outcome, failed := b.failed(current, v1.BuildStepBuild, end); failed {
			return outcome, nil
		}
		// Only BuildKit says what it pushed.
		if err := os.RemoveAll(b.metadataFile(run.ID)); err != nil {
			return work.Outcome{}, fmt.Errorf("the workspace: %w", err)
		}
	}
	profile, err := b.AppArmor.BuildProfile()
	if err != nil {
		return work.Outcome{}, fmt.Errorf("BuildKit: %w", err)
	}
	defer b.endCredential(run, secrets.Registry)
	end, err = b.step(current, b.buildContainer(run, profile), deadline)
	if err != nil {
		return work.Outcome{}, fmt.Errorf("BuildKit: %w", err)
	}
	if outcome, failed := b.failed(current, v1.BuildStepBuild, end); failed {
		return outcome, nil
	}
	digest, err := b.digest(run.ID)
	if err != nil {
		return work.Outcome{}, err
	}
	step, code := v1.BuildStepBuild, 0
	return work.Outcome{State: v1.ResultSucceeded, Data: v1.BuildResult{Digest: &digest, Step: &step, ExitCode: &code}},
		nil
}

// endCredential asks the registry to end the credential BuildKit signed in with. An Agent that stops leaves it to expire.
func (b *Builds) endCredential(run v1.BuildRun, credential v1.RegistryCredential) {
	ctx, cancel := context.WithTimeout(context.Background(), endCredentialWait)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodDelete, "http://"+run.Registry+BuildCredentialPath, nil)
	if err != nil {
		slog.Warn("a build's registry credential is left to expire", "build", run.ID, "error", err)
		return
	}
	request.SetBasicAuth(credential.Username, credential.Password)
	answer, err := (&http.Client{Transport: b.Registry}).Do(request)
	if err != nil {
		slog.Warn("a build's registry credential is left to expire", "build", run.ID, "error", err)
		return
	}
	defer answer.Body.Close()
	if answer.StatusCode != http.StatusNoContent {
		slog.Warn("a build's registry credential is left to expire", "build", run.ID, "status", answer.StatusCode)
	}
}

// started tells the control plane the build runs, so it follows its log.
func (b *Builds) started(current *runningBuild) {
	if b.Progress == nil {
		return
	}
	if err := b.Progress(current.workID, v1.BuildResult{}); err != nil {
		slog.Warn("a build's start was not sent", "build", current.run.ID, "error", err)
	}
}

// failed is the outcome of a step that did not exit 0, saying why.
func (b *Builds) failed(current *runningBuild, step string, end stepEnd) (work.Outcome, bool) {
	if end.exit != nil && end.exit.Code == 0 && !end.timedOut && !end.cancelled {
		return work.Outcome{}, false
	}
	result := v1.BuildResult{Step: &step, TimedOut: end.timedOut, Cancelled: end.cancelled}
	if end.exit != nil {
		code := end.exit.Code
		result.ExitCode, result.OOMKilled = &code, end.exit.OOMKilled
	}
	outcome := work.Outcome{State: v1.ResultFailed, Data: result}
	what := "The build"
	if step == v1.BuildStepClone {
		what = "The clone"
	}
	switch {
	case end.cancelled:
		outcome.Error = "The build was cancelled."
	case end.timedOut:
		outcome.Error = fmt.Sprintf("The build ran past its %s and was stopped.", duration(current.run.TimeoutSeconds))
	case end.exit == nil:
		outcome.Error = what + "'s container ended without an exit code."
	case end.exit.OOMKilled:
		outcome.Error = fmt.Sprintf("%s ran out of memory (exit code %d).", what, end.exit.Code)
	default:
		outcome.Error = fmt.Sprintf("%s exited with code %d.", what, end.exit.Code)
	}
	return outcome, true
}

func (b *Builds) openSecrets(sealed string) (v1.BuildSecrets, error) {
	var secrets v1.BuildSecrets
	if b.Open == nil {
		return secrets, errors.New("this Agent cannot open sealed secrets")
	}
	data, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil {
		return secrets, fmt.Errorf("the build's sealed secrets are not base64: %w", err)
	}
	opened, err := b.Open(data)
	if err != nil {
		return secrets, fmt.Errorf("the build's secrets could not be opened with this Server's key: %w", err)
	}
	if err := json.Unmarshal(opened, &secrets); err != nil {
		return secrets, fmt.Errorf("the build's secrets: %w", err)
	}
	for _, variable := range secrets.Variables {
		if !variableName.MatchString(variable.Name) {
			return secrets, fmt.Errorf("%q is not a build variable's name", variable.Name)
		}
	}
	return secrets, nil
}

func (b *Builds) workspace(id string) string { return filepath.Join(b.Directory, id) }

// tmpfs is the build's directory of secrets, on tmpfs.
func (b *Builds) tmpfs(id string) string { return b.Reconciler.Secrets.container(id) }

// prepare makes the workspace and BuildKit's state, owned by the build's user, and writes the secrets to tmpfs: the
// variables one file each, the Git credential, and BuildKit's registry login and configuration.
func (b *Builds) prepare(run v1.BuildRun, secrets v1.BuildSecrets) error {
	workspace := b.workspace(run.ID)
	if err := os.RemoveAll(workspace); err != nil {
		return fmt.Errorf("the workspace: %w", err)
	}
	for _, directory := range []string{workspace, filepath.Join(workspace, "workspace"),
		filepath.Join(workspace, "buildkit")} {
		if err := mkdirOwned(directory, 0o700); err != nil {
			return fmt.Errorf("the workspace: %w", err)
		}
	}
	if err := b.Reconciler.Secrets.ready(); err != nil {
		return fmt.Errorf("the build's secrets: %w", err)
	}
	directory := b.tmpfs(run.ID)
	if err := os.RemoveAll(directory); err != nil {
		return fmt.Errorf("the build's secrets: %w", err)
	}
	files := map[string][]byte{
		"docker/config.json":      dockerConfig(secrets.Registry, run.Registry),
		"buildkit/buildkitd.toml": fmt.Appendf(nil, buildkitConfig, run.Registry),
	}
	for _, variable := range secrets.Variables {
		files["variables/"+variable.Name] = []byte(variable.Value)
	}
	for name, data := range gitFiles(secrets.Git) {
		files["git/"+name] = data
	}
	for _, sub := range []string{"variables", "git", "docker", "buildkit"} {
		if err := mkdirOwned(filepath.Join(directory, sub), 0o700); err != nil {
			return fmt.Errorf("the build's secrets: %w", err)
		}
	}
	user := &v1.ContainerUser{UID: buildUID, GID: buildUID}
	for name, data := range files {
		if err := writeOwned(filepath.Join(directory, name), data, 0o400, user); err != nil {
			return fmt.Errorf("the build's secrets: %w", err)
		}
	}
	// SSH refuses a user without a passwd entry, which the Git image has not for the build's user.
	if err := os.WriteFile(filepath.Join(directory, "passwd"), []byte(buildPasswd), 0o444); err != nil {
		return fmt.Errorf("the build's secrets: %w", err)
	}
	// The containers mount them read-only.
	return nil
}

// gitFiles are the Git credential's files: a user and a token, or an SSH key and the host keys it trusts.
func gitFiles(credential *v1.GitCredential) map[string][]byte {
	files := map[string][]byte{}
	if credential == nil {
		return files
	}
	if credential.Username != nil && credential.Password != nil {
		files["username"], files["password"] = []byte(*credential.Username), []byte(*credential.Password)
	}
	if credential.PrivateKey != nil {
		files["key"] = []byte(*credential.PrivateKey)
		known := ""
		if credential.KnownHosts != nil {
			known = *credential.KnownHosts
		}
		files["known_hosts"] = []byte(known)
	}
	return files
}

// dockerConfig is BuildKit's registry login: the build's credential for the registry's address.
func dockerConfig(credential v1.RegistryCredential, registry string) []byte {
	auth := base64.StdEncoding.EncodeToString([]byte(credential.Username + ":" + credential.Password))
	data, _ := json.Marshal(map[string]any{"auths": map[string]any{registry: map[string]string{"auth": auth}}})
	return data
}

func mkdirOwned(path string, mode os.FileMode) error {
	if err := os.MkdirAll(path, 0o700); err != nil {
		return err
	}
	if os.Geteuid() == 0 {
		if err := os.Chown(path, buildUID, buildUID); err != nil {
			return err
		}
	}
	return os.Chmod(path, mode)
}

// labels are what each of the build's containers carries: its identity in the Traffic rules, a build's.
func (b *Builds) labels(run v1.BuildRun) map[string]string {
	return map[string]string{LabelBuild: run.ID, LabelApp: run.App, LabelEnvironment: run.Environment,
		LabelRole: v1.RoleBuild}
}

// cloneContainer clones the repository with the Git credential, which no other container sees.
func (b *Builds) cloneContainer(run v1.BuildRun, secrets v1.BuildSecrets) Create {
	user := &v1.ContainerUser{UID: buildUID, GID: buildUID}
	branch := ""
	if run.Git.Branch != nil {
		branch = *run.Git.Branch
	}
	mounts := []Mount{{Source: filepath.Join(b.workspace(run.ID), "workspace"), Destination: BuildWorkspacePath,
		Volume: true}}
	if secrets.Git != nil {
		mounts = append(mounts, Mount{Source: filepath.Join(b.tmpfs(run.ID), "git"), Destination: buildGitPath},
			Mount{Source: filepath.Join(b.tmpfs(run.ID), "passwd"), Destination: "/etc/passwd"})
	}
	return Create{ID: run.ID, Priority: v1.PriorityBuild, Labels: b.labels(run), Mounts: mounts,
		Env: []string{"HOME=/tmp", "WORKSPACE=" + BuildWorkspacePath, "GIT_URL=" + run.Git.URL,
			"GIT_BRANCH=" + branch, "GIT_COMMIT=" + run.Git.Commit},
		Spec: v1.RuntimeSpec{Image: run.GitImage, Command: &[]string{"sh", "-c", cloneScript}, User: user,
			Resources: buildResources(run.Resources)}}
}

// prepareContainer runs the control plane's prepare script, which follows the repository's files, with the variables and
// the workspace only: the registry login is nowhere in it.
func (b *Builds) prepareContainer(run v1.BuildRun) Create {
	return Create{ID: run.ID, Priority: v1.PriorityBuild, Labels: b.labels(run),
		Mounts: []Mount{
			{Source: filepath.Join(b.workspace(run.ID), "workspace"), Destination: BuildWorkspacePath, Volume: true},
			{Source: filepath.Join(b.tmpfs(run.ID), "variables"), Destination: BuildVariablesPath},
		},
		Env: []string{"HOME=" + buildHome},
		Spec: v1.RuntimeSpec{Image: run.Image, Command: &[]string{"sh", "-c", *run.Prepare},
			User: &v1.ContainerUser{UID: buildUID, GID: buildUID}, Resources: buildResources(run.Resources)}}
}

// buildContainer runs the control plane's script in a fresh rootless BuildKit, with the variables, the registry login
// and its configuration read-only, and the workspace and its state written.
func (b *Builds) buildContainer(run v1.BuildRun, appArmorProfile string) Create {
	user := &v1.ContainerUser{UID: buildUID, GID: buildUID}
	workspace, secrets := b.workspace(run.ID), b.tmpfs(run.ID)
	return Create{ID: run.ID, Priority: v1.PriorityBuild, Labels: b.labels(run), Unconfined: true,
		AppArmorProfile: appArmorProfile,
		Mounts: []Mount{
			{Source: filepath.Join(workspace, "workspace"), Destination: BuildWorkspacePath, Volume: true},
			{Source: filepath.Join(workspace, "buildkit"), Destination: buildHome + "/.local/share/buildkit",
				Volume: true},
			{Source: filepath.Join(secrets, "variables"), Destination: BuildVariablesPath},
			{Source: filepath.Join(secrets, "docker"), Destination: buildHome + "/.docker"},
			{Source: filepath.Join(secrets, "buildkit"), Destination: buildHome + "/.config/buildkit"},
		},
		// containerd mounts an empty tmpfs on /run, without the image's /run/user/1000.
		Env: []string{"HOME=" + buildHome, "XDG_RUNTIME_DIR=/tmp/run"},
		Spec: v1.RuntimeSpec{Image: run.Image, Command: &[]string{"sh", "-c", run.Script}, User: user,
			Resources: buildResources(run.Resources)}}
}

func buildResources(resources v1.BuildResources) v1.Resources {
	pids := buildPids
	return v1.Resources{CPULimitMillis: resources.CPULimitMillis, CPUReservationMillis: resources.CPUReservationMillis,
		MemoryLimitBytes: resources.MemoryLimitBytes, PidsLimit: &pids}
}

// step pulls a container's image, runs it to its exit, and removes it; its deadline and a cancel stop it.
func (b *Builds) step(current *runningBuild, create Create, deadline time.Time) (stepEnd, error) {
	runtime, ctx := b.Reconciler.Runtime, current.ctx
	if b.isCancelled(current) {
		return stepEnd{cancelled: true}, nil
	}
	if err := runtime.Pull(ctx, create.Spec.Image, nil); err != nil {
		return stepEnd{}, fmt.Errorf("the image %s could not be pulled: %w", create.Spec.Image, err)
	}
	if err := runtime.Remove(ctx, create.ID); err != nil {
		return stepEnd{}, fmt.Errorf("the build's previous container was not removed: %w", err)
	}
	defer func() {
		if err := runtime.Remove(context.WithoutCancel(ctx), create.ID); err != nil {
			slog.Error("a build's container was not removed", "build", create.ID, "error", err)
		}
	}()
	if err := runtime.Create(ctx, create); err != nil {
		return stepEnd{}, fmt.Errorf("the container was not made: %w", err)
	}
	if _, err := runtime.Start(ctx, create.ID, nil); err != nil {
		return stepEnd{}, fmt.Errorf("the container did not start: %w", err)
	}
	exits, err := runtime.Wait(ctx, create.ID)
	if err != nil {
		return stepEnd{}, fmt.Errorf("the container could not be watched: %w", err)
	}
	timer := time.NewTimer(max(deadline.Sub(b.now()), 0))
	defer timer.Stop()
	select {
	case exit := <-exits:
		return stepEnd{exit: &exit}, nil
	case <-timer.C:
		return stepEnd{exit: b.stopStep(ctx, create.ID, exits), timedOut: true}, nil
	case <-current.cancel:
		return stepEnd{exit: b.stopStep(ctx, create.ID, exits), cancelled: true}, nil
	case <-ctx.Done():
		return stepEnd{}, ctx.Err()
	}
}

// stopStep sends a build's container SIGTERM, kills it after buildStopWait, and answers its exit, if it came.
func (b *Builds) stopStep(ctx context.Context, id string, exits <-chan Exit) *Exit {
	ctx = context.WithoutCancel(ctx)
	for _, step := range []struct {
		signal syscall.Signal
		wait   time.Duration
	}{{syscall.SIGTERM, buildStopWait}, {syscall.SIGKILL, killWait}} {
		if err := b.Reconciler.Runtime.Signal(ctx, id, step.signal); err != nil {
			return nil
		}
		timer := time.NewTimer(step.wait)
		select {
		case exit := <-exits:
			timer.Stop()
			return &exit
		case <-timer.C:
		}
	}
	return nil
}

func (b *Builds) metadataFile(id string) string {
	return filepath.Join(b.workspace(id), "workspace", BuildMetadataFile)
}

// digest is the pushed image's digest, from the metadata file BuildKit wrote in the workspace.
func (b *Builds) digest(id string) (string, error) {
	data, err := os.ReadFile(b.metadataFile(id))
	if err != nil {
		return "", fmt.Errorf("BuildKit wrote no metadata file, so the image's digest is unknown: %w", err)
	}
	var metadata struct {
		Digest string `json:"containerimage.digest"`
	}
	if err := json.Unmarshal(data, &metadata); err != nil || !imageDigest.MatchString(metadata.Digest) {
		return "", errors.New("BuildKit's metadata file names no image digest")
	}
	return metadata.Digest, nil
}

func (b *Builds) isCancelled(current *runningBuild) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return current.cancelled
}

// finish removes the build's secrets and workspace, keeps its log, and finishes its item.
func (b *Builds) finish(current *runningBuild, outcome work.Outcome) {
	b.clean(current.run.ID)
	ended := b.now()
	if err := b.writeMeta(current.run, &ended); err != nil {
		slog.Warn("a build's end was not kept beside its log", "build", current.run.ID, "error", err)
	}
	b.mu.Lock()
	current.ended = ended
	b.mu.Unlock()
	current.stop()
	close(current.done)
	if b.Finish == nil {
		return
	}
	if err := b.Finish(current.workID, outcome); err != nil {
		slog.Error("a build's outcome was not journalled", "build", current.run.ID, "error", err)
	}
}

// clean removes a build's secrets from tmpfs and its workspace.
func (b *Builds) clean(id string) {
	if err := b.Reconciler.Secrets.Remove(id); err != nil {
		slog.Warn("a build's secrets were not removed from tmpfs", "build", id, "error", err)
	}
	if err := os.RemoveAll(b.workspace(id)); err != nil {
		slog.Warn("a build's workspace was not removed", "build", id, "error", err)
	}
}

// Resume removes what the builds of a previous Agent left: their containers, secrets and workspaces. A build's
// workspace is made before its containers and removed after them, so the workspaces name every build left. Their
// items fail as interrupted (work.Runner), and the control plane's queue builds them again.
func (b *Builds) Resume(ctx context.Context) {
	entries, err := os.ReadDir(b.Directory)
	if err != nil {
		return
	}
	for _, entry := range entries {
		id := entry.Name()
		if !buildID.MatchString(id) {
			continue
		}
		if err := b.Reconciler.Runtime.Remove(ctx, id); err != nil {
			slog.Warn("a previous Agent's build container was not removed", "build", id, "error", err)
		}
		b.clean(id)
		if meta, ok := b.readMeta(id); ok && meta.FinishedAt == nil {
			ended := b.now()
			meta.FinishedAt = &ended
			if err := b.saveMeta(id, meta); err != nil {
				slog.Warn("a build's end was not kept beside its log", "build", id, "error", err)
			}
		}
		slog.Info("removed a build a previous Agent left", "build", id)
	}
}

func (b *Builds) metaPath(id string) string {
	return filepath.Join(b.Reconciler.Logs.dir(id), buildMeta)
}

func (b *Builds) writeMeta(run v1.BuildRun, finished *time.Time) error {
	return b.saveMeta(run.ID, buildMetaFile{App: run.App, Environment: run.Environment, FinishedAt: finished})
}

func (b *Builds) saveMeta(id string, meta buildMetaFile) error {
	data, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(b.Reconciler.Logs.dir(id), 0o700); err != nil {
		return err
	}
	return statefile.Write(b.metaPath(id), data, 0o600)
}

func (b *Builds) readMeta(id string) (buildMetaFile, bool) {
	var meta buildMetaFile
	if !buildID.MatchString(id) {
		return meta, false
	}
	data, err := os.ReadFile(b.metaPath(id))
	if errors.Is(err, fs.ErrNotExist) || err != nil {
		return meta, false
	}
	return meta, json.Unmarshal(data, &meta) == nil
}

// lookup is a build's Environment and a channel closed once it ended: one this Agent runs or ran, or one whose log a
// previous Agent kept. Housekeeping removes a log a day after its last write.
func (b *Builds) lookup(id string) (environment string, done <-chan struct{}, ok bool) {
	b.mu.Lock()
	current, known := b.builds[id]
	b.mu.Unlock()
	if known {
		return current.run.Environment, current.done, true
	}
	meta, found := b.readMeta(id)
	if !found {
		return "", nil, false
	}
	ended := make(chan struct{})
	if meta.FinishedAt != nil {
		close(ended)
	}
	return meta.Environment, ended, true
}
