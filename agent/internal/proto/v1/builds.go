package v1

// BuildRun is a build.run's payload (work.build.run.json): one build of an App's repository into an image on this
// Server. The Agent clones Git at Commit with GitImage, runs Prepare, when there is one, with `sh -c` in a container
// from Image that holds no registry credential, since it reads the repository's files, then Script in a fresh rootless
// BuildKit container from Image, which pushes to the Compute's registry at Registry (`address:port` on wg0) and writes
// the image's digest to its metadata file. ID names its containers, its log, its workspace under
// /var/lib/fastploy/builds and its secrets' tmpfs. Sealed is BuildSecrets sealed to this Server (age, base64). The
// build is stopped once it ran TimeoutSeconds.
type BuildRun struct {
	ID             string         `json:"id"`
	App            string         `json:"app"`
	Environment    string         `json:"environment"`
	Git            BuildGit       `json:"git"`
	Image          string         `json:"image"`
	GitImage       string         `json:"gitImage"`
	Prepare        *string        `json:"prepare"`
	Script         string         `json:"script"`
	Registry       string         `json:"registry"`
	Resources      BuildResources `json:"resources"`
	TimeoutSeconds int            `json:"timeoutSeconds"`
	Sealed         string         `json:"sealed"`
}

// BuildGit is the repository a build clones: its URL without credentials, the branch it fetches first (nil for the
// remote's default), and the commit it checks out.
type BuildGit struct {
	URL    string  `json:"url"`
	Branch *string `json:"branch"`
	Commit string  `json:"commit"`
}

// BuildResources are the Compute's build settings as the BuildKit container's cgroup applies them: nil for none, as on
// a Build Server, which runs nothing else.
type BuildResources struct {
	CPULimitMillis       *int   `json:"cpuLimitMillis"`
	CPUReservationMillis *int   `json:"cpuReservationMillis"`
	MemoryLimitBytes     *int64 `json:"memoryLimitBytes"`
}

// BuildSecrets is what a BuildRun's Sealed holds (build-secrets.json): the build variables, which BuildKit reads as
// secrets from a read-only tmpfs; the Git credential, which only the clone sees; and the registry credential BuildKit
// pushes the build's one tag and its App's layer cache with.
type BuildSecrets struct {
	Variables []Variable         `json:"variables"`
	Git       *GitCredential     `json:"git"`
	Registry  RegistryCredential `json:"registry"`
}

// GitCredential signs a clone in: a user and a token over HTTPS, or an SSH key with the host keys it trusts.
type GitCredential struct {
	Username   *string `json:"username"`
	Password   *string `json:"password"`
	PrivateKey *string `json:"privateKey"`
	KnownHosts *string `json:"knownHosts"`
}

// BuildCancel is a build.cancel's payload (work.build.cancel.json): the build to stop.
type BuildCancel struct {
	ID string `json:"id"`
}

// BuildResult is the data of a build.run's results (result.build.run.json): a RUNNING result once the clone started,
// with nothing set, and the final one with how it ended. Digest is the pushed image's, null unless it succeeded;
// ExitCode is the last step's, null when none ran to an exit. Step is the step that ended it: "clone" or "build".
type BuildResult struct {
	Digest    *string `json:"digest"`
	Step      *string `json:"step"`
	ExitCode  *int    `json:"exitCode"`
	OOMKilled bool    `json:"oomKilled"`
	TimedOut  bool    `json:"timedOut"`
	Cancelled bool    `json:"cancelled"`
}

// The steps of a build.
const (
	BuildStepClone = "clone"
	BuildStepBuild = "build"
)
