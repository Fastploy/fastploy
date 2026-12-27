package v1

import "time"

// WorkloadsDesired is the workloads document: every Replica this Server should hold, with its runtime spec and its
// desired state, revisioned per Server (work.workloads.desired.json). The Agent keeps the last one on disk and runs it
// while the control plane is away. CronJobs are the Cron jobs this Server fires, each owned through Ownership.
// Generation counts the Server's documents: the control plane raises it with every new one, and the Agent refuses a
// document of a lower generation than the one it applied, which only a control plane restored from an earlier point
// sends. A document kept before generations has none (0).
type WorkloadsDesired struct {
	Generation int64            `json:"generation,omitempty"`
	Replicas   []Replica        `json:"replicas"`
	Ownership  []OwnershipEpoch `json:"ownership"`
	CronJobs   []CronJob        `json:"cronJobs"`
	// Volumes are this Server's that grow by themselves.
	Volumes []VolumeLimit `json:"volumes,omitempty"`
}

// VolumeLimit is a volume that grows before it is full, up to MaxBytes.
type VolumeLimit struct {
	Volume   string `json:"volume"`
	MaxBytes int64  `json:"maxBytes"`
}

// CronJob is a Cron job this Server fires. Its workload is "cron:<ID>", which the document's Ownership holds at its
// epoch. Schedule is five cron fields on UTC; each Run is a task of the App's current runtime spec, whose command runs
// Command with sh -c, stopped once it ran TimeoutSeconds. Since is when the job became this Server's: only the times it
// falls due after Since are this Server's to fire.
type CronJob struct {
	ID             string      `json:"id"`
	App            string      `json:"app"`
	Environment    string      `json:"environment"`
	Priority       Priority    `json:"priority"`
	Schedule       string      `json:"schedule"`
	Command        string      `json:"command"`
	Spec           RuntimeSpec `json:"spec"`
	TimeoutSeconds int         `json:"timeoutSeconds"`
	Since          time.Time   `json:"since"`
}

// OwnershipEpoch is a fenceable workload ("cron:<id>", "postgres:<id>", "volume:<id>") and its ownership epoch, a
// counter the control plane raises on every move. In the workloads document, the workloads this Server owns.
type OwnershipEpoch struct {
	Workload string `json:"workload"`
	Epoch    int64  `json:"epoch"`
}

// Replica is one container the Server runs for an App. ID is the Replica's stable short ID, which names its container,
// its logs and its terminal, and stays the same through its restarts. Environment is the Environment it belongs to:
// the Agent refuses a stream that names another. Role is what the container is to its App: one of its own Replicas
// (RoleApp), a PostgreSQL database's connection pooler (RolePooler) or its WAL stream (RoleBackup), the identity the
// Traffic rules give its address. WALStream is set on a WAL stream alone.
type Replica struct {
	ID          string       `json:"id"`
	App         string       `json:"app"`
	Environment string       `json:"environment"`
	Role        string       `json:"role"`
	Priority    Priority     `json:"priority"`
	State       ReplicaState `json:"state"`
	Spec        RuntimeSpec  `json:"spec"`
	WALStream   *WALStream   `json:"walStream"`
}

// WALStream is a PostgreSQL database's WAL stream: the backup runner streaming the WAL of the database's
// Continuous PostgreSQL policy, Policy. The Agent binds the policy's spool on this Server, which outlives the
// container, at WALSpoolPath, and writes the policy's WAL storage credential (StorageConsumerWAL, subject Policy) to
// WALCredentialPath, replacing it each time a new one arrives, without a restart. While the Replica's state is DRAIN,
// the stream the database moved away from, the Agent keeps an empty file at WALDrainingPath: the runner then uploads
// its spool and leaves the replication slot to the database's new stream.
type WALStream struct {
	Policy string `json:"policy"`
}

// Where a WAL stream's container finds its spool, its storage credential and whether it drains.
const (
	WALSpoolPath      = "/wal/queue"
	WALCredentialPath = "/run/fastploy/storage/credential.json"
	WALDrainingPath   = "/run/fastploy/storage/draining"
)

// Priority orders workloads when a Server runs short: production before previews, previews before builds. The Agent
// makes the kernel's out-of-memory killer take the lower priorities first.
type Priority string

// The priorities, highest first.
const (
	PriorityProduction Priority = "PRODUCTION"
	PriorityPreview    Priority = "PREVIEW"
	PriorityBuild      Priority = "BUILD"
)

// ReplicaState is what the control plane wants of a Replica: RUN and DRAIN keep its container running (DRAIN takes it
// out of the proxy's rotation), STOP stops it with its stop signal and grace period and removes its container.
type ReplicaState string

// The desired states.
const (
	ReplicaRun   ReplicaState = "RUN"
	ReplicaDrain ReplicaState = "DRAIN"
	ReplicaStop  ReplicaState = "STOP"
)

// RuntimeSpec is how a Replica's container runs. Image is always a reference by digest (`name@sha256:…`), resolved at
// deploy. Command replaces the image's entrypoint and Args its command, as a Pod's do; null keeps the image's.
// StopSignal is a signal's name, such as SIGTERM, or null for the image's own (its STOPSIGNAL, else SIGTERM); after
// GracePeriodSeconds the container is killed. Sealed is the
// SHA-256 of the Deployment's sealed bundle (its variables, file mounts and registry credential, artifact
// `sealed.<hash>`), or null: the container then starts through fastploy-init, which reads the variables and expands
// `$(NAME)` in Command and Args. PreStop, when set, runs in the container before its stop signal, within the grace
// period (PostgreSQL's CHECKPOINT, so its shutdown has little left to write). ImageMounts are OCI images mounted into
// the container read-only, or null for none. Certificate is a certificate the container serves itself, or null.
type RuntimeSpec struct {
	Image              string             `json:"image"`
	Command            *[]string          `json:"command"`
	Args               *[]string          `json:"args"`
	Sealed             *string            `json:"sealed"`
	WorkingDir         *string            `json:"workingDir"`
	User               *ContainerUser     `json:"user"`
	Resources          Resources          `json:"resources"`
	StopSignal         *string            `json:"stopSignal"`
	GracePeriodSeconds int                `json:"gracePeriodSeconds"`
	Startup            *Probe             `json:"startup"`
	Readiness          *Probe             `json:"readiness"`
	Volumes            []VolumeMount      `json:"volumes"`
	PreStop            *[]string          `json:"preStop"`
	ImageMounts        *ImageMounts       `json:"imageMounts"`
	Certificate        *ServedCertificate `json:"certificate"`
}

// ServedCertificate is a certificate a container serves itself: a public MySQL or MariaDB, whose clients do TLS with
// the server, past the proxy's gate. The Agent writes Chain to tls.crt and the key, sealed to this Server's
// key (age, base64), opened to tls.key, in a directory of its own on tmpfs bound read-only at Path. Which certificate
// it is is not part of the spec's hash: a renewed one is written into the running container's directory and Reload
// runs in the container (with its variables), so renewal never replaces the container.
type ServedCertificate struct {
	Path      string   `json:"path"`
	Chain     string   `json:"chain"`
	SealedKey string   `json:"sealedKey"`
	Reload    []string `json:"reload"`
}

// ImageMounts are OCI images mounted into the container read-only, each image's root filesystem at Root/<Name>: a
// PostgreSQL database's extensions. Root is bound from a directory of the Agent's with slave
// propagation, so an image added to a running container's spec is mounted into it without a restart; one removed stays
// until the container is made again. Which images are mounted is not part of the spec's hash: changing them alone never
// replaces the container.
type ImageMounts struct {
	Root   string       `json:"root"`
	Images []ImageMount `json:"images"`
}

// ImageMount is one image, by digest, and the directory under ImageMounts.Root it is mounted at.
type ImageMount struct {
	Name  string `json:"name"`
	Image string `json:"image"`
}

// VolumeMount binds a volume of this Server into the container at Path, read-only when ReadOnly. The Agent stages
// each volume once, however many containers bind it, and the container's user owns a new volume's empty root. With
// Snapshot, it binds that snapshot of the volume instead, always read-only: a Volume Backup's task reads its source
// so (capability volume.snapshots).
type VolumeMount struct {
	Volume   string  `json:"volume"`
	Path     string  `json:"path"`
	ReadOnly bool    `json:"readOnly"`
	Snapshot *string `json:"snapshot"`
}

// ContainerUser is the user and group the container's processes run as; null runs the image's.
type ContainerUser struct {
	UID int `json:"uid"`
	GID int `json:"gid"`
}

// Resources are the container's limits (cpu.max, memory.max, pids.max) and its CPU reservation (cpu.weight). A null
// limit is none; a null pids limit is 4096.
type Resources struct {
	CPULimitMillis       *int   `json:"cpuLimitMillis"`
	CPUReservationMillis *int   `json:"cpuReservationMillis"`
	MemoryLimitBytes     *int64 `json:"memoryLimitBytes"`
	PidsLimit            *int   `json:"pidsLimit"`
}

// Probe is a startup or readiness check: exactly one of an HTTP GET, a TCP connection or a command in the container,
// with a Pod's timing. HTTP and TCP checks reach the port inside the container's network namespace.
type Probe struct {
	HTTP                *HTTPProbe `json:"http"`
	TCP                 *TCPProbe  `json:"tcp"`
	Command             *[]string  `json:"command"`
	InitialDelaySeconds int        `json:"initialDelaySeconds"`
	PeriodSeconds       int        `json:"periodSeconds"`
	TimeoutSeconds      int        `json:"timeoutSeconds"`
	FailureThreshold    int        `json:"failureThreshold"`
	SuccessThreshold    int        `json:"successThreshold"`
}

// HTTPProbe passes on a status from 200 to 399. HTTPS checks do not verify the certificate; Headers
// are sent with the request.
type HTTPProbe struct {
	Port    int          `json:"port"`
	Path    string       `json:"path"`
	HTTPS   bool         `json:"https"`
	Headers []HTTPHeader `json:"headers"`
}

// HTTPHeader is one header an HTTP check sends.
type HTTPHeader struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// TCPProbe passes once a connection opens.
type TCPProbe struct {
	Port int `json:"port"`
}

// RuntimeContainers answers GET agent:80/v1/runtime/containers (runtime.containers.json): the revision of the
// workloads document applied, whether Fastploy's containerd answers, and each Replica's container as observed now.
type RuntimeContainers struct {
	Revision   *string           `json:"revision"`
	Healthy    bool              `json:"healthy"`
	Containers []ContainerStatus `json:"containers"`
}

// The phases of a Replica's container.
const (
	PhasePulling  = "PULLING"
	PhaseStarting = "STARTING"
	PhaseRunning  = "RUNNING"
	PhaseBackoff  = "BACKOFF"
	PhaseStopped  = "STOPPED"
	PhaseFailed   = "FAILED"
)

// ContainerStatus is one Replica's container: its phase (PULLING, STARTING until its startup check passes, RUNNING,
// BACKOFF before a restart, STOPPED, FAILED for a spec the Agent refuses), whether its readiness check passes, its
// restarts, its last exit, what went wrong last in words, the TCP ports it listens on, and its address on the
// container network (null before its first start, or on a Server without a container subnet). Crashes counts the runs
// in a row that ended in an exit or a failed start, as of the last one: a run of 10 minutes starts the count again,
// and a container started without having crashed, as after its Server restarted, starts it at 0, so a reboot is never
// a crash, while Restarts counts every restart since the Replica was made.
type ContainerStatus struct {
	ID          string         `json:"id"`
	App         string         `json:"app"`
	Environment string         `json:"environment"`
	Phase       string         `json:"phase"`
	Ready       bool           `json:"ready"`
	Restarts    int            `json:"restarts"`
	Crashes     int            `json:"crashes"`
	StartedAt   *time.Time     `json:"startedAt"`
	ReadySince  *time.Time     `json:"readySince"`
	LastExit    *ContainerExit `json:"lastExit"`
	Message     *string        `json:"message"`
	Ports       []int          `json:"ports"`
	Address     *string        `json:"address"`
}

// ContainerExit is how a container's last run ended: its exit code, the signal that ended it (a code over 128), whether
// the kernel killed it for memory, when, and the last 4 KiB of its log.
type ContainerExit struct {
	Code       int       `json:"code"`
	Signal     *string   `json:"signal"`
	OOMKilled  bool      `json:"oomKilled"`
	FinishedAt time.Time `json:"finishedAt"`
	Output     string    `json:"output"`
}

// RuntimeStats answers GET agent:80/v1/runtime/stats (runtime.stats.json): the Server's and each running container's
// counters and gauges, read when asked, for usage charts, autoscaling and right-sizing. Counters count from a start
// (the Server's boot, the container's run), so a reader compares two readings of the same start.
type RuntimeStats struct {
	At         time.Time        `json:"at"`
	Server     ServerStats      `json:"server"`
	Containers []ContainerStats `json:"containers"`
}

// ServerStats is the Server as a whole: when it booted, its CPU time since then (/proc/stat's busy time, steal left
// out), its memory in use (/proc/meminfo's MemTotal less MemAvailable), the bytes its physical network interfaces
// received and sent, and its disk: the filesystem of /var/lib, with the volume filesystem's loop file counted by what
// its volumes hold, or the volume filesystem's own device added.
type ServerStats struct {
	BootedAt          time.Time `json:"bootedAt"`
	CPUUsageMicros    int64     `json:"cpuUsageMicros"`
	MemoryBytes       int64     `json:"memoryBytes"`
	NetworkRxBytes    int64     `json:"networkRxBytes"`
	NetworkTxBytes    int64     `json:"networkTxBytes"`
	DiskUsedBytes     int64     `json:"diskUsedBytes"`
	DiskCapacityBytes int64     `json:"diskCapacityBytes"`
}

// ContainerStats is one container's cgroup and network since its run started: CPU time (cpu.stat usage_usec), memory in
// use without the reclaimable page cache (memory.current less inactive_file), its memory limit, its processes, the bytes
// it read and wrote on block devices (io.stat), the bytes it received and sent on its veth (null without one), and each
// volume it binds, as statfs sees the volume's filesystem.
type ContainerStats struct {
	ID               string        `json:"id"`
	StartedAt        *time.Time    `json:"startedAt"`
	CPUUsageMicros   int64         `json:"cpuUsageMicros"`
	MemoryBytes      int64         `json:"memoryBytes"`
	MemoryLimitBytes *int64        `json:"memoryLimitBytes"`
	Pids             int           `json:"pids"`
	IOReadBytes      int64         `json:"ioReadBytes"`
	IOWriteBytes     int64         `json:"ioWriteBytes"`
	NetworkRxBytes   *int64        `json:"networkRxBytes"`
	NetworkTxBytes   *int64        `json:"networkTxBytes"`
	Volumes          []VolumeStats `json:"volumes"`
}

// VolumeStats is a volume's filesystem: the bytes in use and its size.
type VolumeStats struct {
	Volume        string `json:"volume"`
	UsedBytes     int64  `json:"usedBytes"`
	CapacityBytes int64  `json:"capacityBytes"`
}

// LogEntry is one line of a container's log as the Agent keeps it and the logs stream sends it (log.entry.json):
// GET agent:80/v1/runtime/containers/{id}/logs answers JSON lines of these.
type LogEntry struct {
	Time   time.Time `json:"time"`
	Stream string    `json:"stream"`
	Log    string    `json:"log"`
}

// ExecRequest is the first frame of an exec stream (exec.request.json), a text message on the WebSocket of
// GET agent:80/v1/runtime/containers/{id}/exec. Every later frame is binary, its first byte the channel (ExecStdin to
// ExecCloseStdin).
type ExecRequest struct {
	Environment    string   `json:"environment"`
	Command        []string `json:"command"`
	TTY            bool     `json:"tty"`
	Stdin          bool     `json:"stdin"`
	Columns        int      `json:"columns"`
	Rows           int      `json:"rows"`
	TimeoutSeconds *int     `json:"timeoutSeconds"`
}

// The exec stream's channels: stdin, stdout and stderr carry bytes; exit carries ExecExit, the last frame; resize
// carries ExecResize; close stdin carries nothing.
const (
	ExecStdin      byte = 0
	ExecStdout     byte = 1
	ExecStderr     byte = 2
	ExecExitFrame  byte = 3
	ExecResizeCode byte = 4
	ExecCloseStdin byte = 5
)

// ExecExit ends an exec stream (exec.exit.json): the process's exit code, the signal that ended it, whether the kernel
// killed it for the container's memory, and the error that kept it from running or finishing (a timeout, a command not
// found), or null.
type ExecExit struct {
	Code      int     `json:"code"`
	Signal    *string `json:"signal"`
	OOMKilled bool    `json:"oomKilled"`
	Error     *string `json:"error"`
}

// ExecResize resizes an exec stream's terminal (exec.resize.json).
type ExecResize struct {
	Columns int `json:"columns"`
	Rows    int `json:"rows"`
}

// TaskRun is a task.run's payload (work.task.run.json): one container run once to its exit, such
// as a Deployment's pre-deploy step, a command someone runs or a database backup. ID names its container, its logs and
// its variables' tmpfs, as a Replica's ID does; Spec is a Replica's runtime spec without checks. The task is stopped
// once it ran TimeoutSeconds. CronJob names the Cron job a Run now runs, null for any other task: the Agent refuses it
// while a Run of that job goes on or the job is fenced, and fences it with the job. Sidecars run beside it in its
// network namespace from its start to its end (capability tasks.sidecars), such as a Test restore's throwaway database.
type TaskRun struct {
	ID             string        `json:"id"`
	App            string        `json:"app"`
	Environment    string        `json:"environment"`
	Priority       Priority      `json:"priority"`
	Spec           RuntimeSpec   `json:"spec"`
	TimeoutSeconds int           `json:"timeoutSeconds"`
	CronJob        *string       `json:"cronJob"`
	Sidecars       []TaskSidecar `json:"sidecars"`
	// Role is the identity its container has in the Traffic rules: TASK reaches what its App reaches, BACKUP (the
	// backup runner's backups, Test restores and restores) the resolver, the internet and its database only.
	Role string `json:"role"`
}

// TaskSidecar is a container a task runs beside its own (work.task.run.json): Name names it within the task (its
// container is "<task>-<name>"), and Spec is a runtime spec without checks, snapshots or a stop command, with its own
// sealed bundle, image mounts and volumes (capability tasks.sidecarVolumes). It shares the task's network namespace, so
// the two reach each other on 127.0.0.1.
type TaskSidecar struct {
	Name string      `json:"name"`
	Spec RuntimeSpec `json:"spec"`
}

// TaskCancel is a task.cancel's payload (work.task.cancel.json): the task to stop.
type TaskCancel struct {
	ID string `json:"id"`
}

// TaskResult is the data of a task.run's results (result.task.run.json): a RUNNING result once its container started,
// with its address on the container network, and the final one with how it ended. ExitCode is null until it ended, and
// when it never ran. Fenced says the Server's lease stopped it (a Run now of a fenced Cron job), and Lost that it may have
// run and how it ended is unknown, as after its Server restarted: the Agent never runs it again.
type TaskResult struct {
	Address   *string `json:"address"`
	ExitCode  *int    `json:"exitCode"`
	OOMKilled bool    `json:"oomKilled"`
	TimedOut  bool    `json:"timedOut"`
	Cancelled bool    `json:"cancelled"`
	Fenced    bool    `json:"fenced"`
	Lost      bool    `json:"lost"`
}
