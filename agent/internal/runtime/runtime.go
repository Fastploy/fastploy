// Package runtime is the Agent's container runtime: it turns the workloads document into containers on Fastploy's own
// containerd and keeps them so. Each Replica has a supervisor that pulls its image by digest, creates its container
// with its limits and security defaults, starts it with its log going to the Agent's logger, runs its startup and
// readiness checks, and restarts it with a growing backoff when it exits. Containers outlive the Agent: a restarted
// Agent adopts them by their labels and restarts none. The package also serves the runtime's streams: the containers'
// state, their logs, exec, port forwards, archives of their files and their cgroups' statistics.
package runtime

import (
	"context"
	"errors"
	"io"
	"net/netip"
	"syscall"
	"time"

	"github.com/fastploy/fastploy/agent/internal/initproc"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// Namespace is containerd's namespace for every container Fastploy runs.
const Namespace = "fastploy"

// The labels every Replica's container carries, by which a restarted Agent finds and adopts it.
const (
	LabelReplica     = "fastploy.com/replica"
	LabelApp         = "fastploy.com/app"
	LabelEnvironment = "fastploy.com/environment"
	// LabelSpec is the SHA-256 of the runtime spec the container was made from: another spec replaces it.
	LabelSpec = "fastploy.com/spec"
	// LabelRestarts is how often the Replica restarted before this container was made.
	LabelRestarts = "fastploy.com/restarts"
	// LabelCrashes is how many runs in a row had crashed before this container was made (ContainerStatus.Crashes).
	LabelCrashes = "fastploy.com/crashes"
	// LabelAddress is the container's address on the container network: the one it runs with once started, and on a
	// container just made the Replica's previous one, which it keeps when it is free.
	LabelAddress = "fastploy.com/address"
	// LabelNetwork is NetworkHost on a container that runs on the Server's own network, and NetworkJoined on a task's
	// sidecar, which runs in its task's network namespace: Start attaches neither to the container network.
	LabelNetwork  = "fastploy.com/network"
	NetworkHost   = "host"
	NetworkJoined = "joined"
)

// ErrNotFound is a container or image the runtime does not have.
var ErrNotFound = errors.New("not found")

// Runtime is what the supervisors need of containerd. Containerd implements it on a Server; tests use a fake.
type Runtime interface {
	// Healthy answers whether the runtime answers at all.
	Healthy(ctx context.Context) error
	// CheckPrivilegeDrop runs the runtime check's container, fastploy-init dropping from root to an unprivileged user
	// (check.go), and answers why it failed.
	CheckPrivilegeDrop(ctx context.Context, init string) error
	// Pull makes sure the image is present and unpacked, pulling it by its digest when it is not, with the registry
	// credential when there is one, which it holds in memory only.
	Pull(ctx context.Context, image string, credential *v1.RegistryCredential) error
	// List is every Replica's, task's, task sidecar's and build's container in Namespace with its labels and its task's
	// state.
	List(ctx context.Context) ([]Container, error)
	// Create makes the container from its spec, with labels; the container must not exist.
	Create(ctx context.Context, create Create) error
	// Start starts the container's task, its output going to the logger, attached to the container network, and
	// returns its process ID and address. A task that ended before is deleted first.
	Start(ctx context.Context, id string) (Started, error)
	// Wait returns a channel that receives the running task's exit, once.
	Wait(ctx context.Context, id string) (<-chan Exit, error)
	// Signal sends the task's init process a signal; ImageStopSignal sends the container's own stop signal, its
	// image's STOPSIGNAL, else SIGTERM.
	Signal(ctx context.Context, id string, signal syscall.Signal) error
	// Kill ends every process of the container at once through its cgroup, without the runtime, which may not answer. A
	// container whose cgroup is gone is no error.
	Kill(id string) error
	// Remove deletes the container's task, the container and its snapshot; a container that is not there is no error.
	Remove(ctx context.Context, id string) error
	// Exec runs a process in the running container.
	Exec(ctx context.Context, id string, process ExecProcess) (Process, error)
}

// ImageStopSignal asks Signal for the container's own stop signal: a spec that names none stops its container as Docker
// does, with the image's STOPSIGNAL (PostgreSQL's SIGINT), else SIGTERM.
const ImageStopSignal syscall.Signal = 0

// TaskState is what a container's task is doing.
type TaskState string

// The states of a container's task.
const (
	TaskNone    TaskState = "NONE"
	TaskRunning TaskState = "RUNNING"
	TaskStopped TaskState = "STOPPED"
	// TaskUnknown is a container whose task the runtime could not read, as when a busy Server does not answer in time:
	// it may run.
	TaskUnknown TaskState = "UNKNOWN"
)

// Container is one container as the runtime holds it.
type Container struct {
	ID     string
	Labels map[string]string
	Task   TaskState
	PID    int
	// Exit is a stopped task's exit; nil otherwise.
	Exit *Exit
}

// Create is a container to make: its ID (the Replica's), its spec and priority, and its labels. A container of a
// sealed bundle starts through Init (fastploy-init on the host, mounted at initproc.Path) with Mounts: its variables
// file and file mounts from tmpfs. ResolvConf is the container network's resolv.conf, set by the runtime that attaches
// containers to it. HostNetwork and Env are for the Agent's own system workloads, such as the Compute's registry
// (agent/internal/registry): the Server's network instead of the container network (with the label LabelNetwork
// NetworkHost), and variables set over the image's; a Replica has neither. JoinNetwork is the network namespace a
// task's sidecar runs in, its task's (/proc/<pid>/ns/net), with the label LabelNetwork NetworkJoined. Unconfined is a
// build's BuildKit container (builds.go): no seccomp filter, and its processes may gain privileges, which rootless
// BuildKit's user namespace needs (newuidmap); nothing else runs so. AppArmorProfile is the AppArmor profile its
// processes run under, "" for none: a build's BuildKit container's where AppArmor restricts user namespaces
// (apparmor.go).
type Create struct {
	ID          string
	Spec        v1.RuntimeSpec
	Priority    v1.Priority
	Labels      map[string]string
	Init        string
	Mounts      []Mount
	ResolvConf  string
	HostNetwork bool
	Env         []string
	JoinNetwork string
	Unconfined  bool
	// AppArmorProfile is loaded already.
	AppArmorProfile string
}

// Started is a task just started: its process ID and its address on the container network, empty without one.
type Started struct {
	PID     int
	Address string
}

// Network attaches a container's network namespace to the Server's container network (agent/internal/netstack): it
// takes preferred when that address is free, and answers the address it took. ResolvConf is the containers'
// resolv.conf, which names the Server's resolver.
type Network interface {
	Attach(ctx context.Context, id, namespace string, preferred netip.Addr) (netip.Addr, error)
	ResolvConf() (string, error)
}

// Exit is how a task ended: its code (128 and the signal when a signal ended it), when, and whether the kernel killed it
// for memory (the cgroup's oom_kill count). Unknown says the task went while containerd was away, so nobody saw its code.
type Exit struct {
	Code      int
	At        time.Time
	OOMKilled bool
	Unknown   bool
}

// ExecProcess is a process to run in a container. Env are variables set over the container's own environment.
type ExecProcess struct {
	Command []string
	Env     []initproc.Variable
	TTY     bool
	Stdin   io.Reader
	Stdout  io.Writer
	Stderr  io.Writer
}

// Process is an exec'd process.
type Process interface {
	// Wait blocks until the process exits and returns its exit code.
	Wait(ctx context.Context) (int, error)
	// OOMKilled says, once Wait returned, whether the kernel killed the process for the container's memory.
	OOMKilled() bool
	Resize(ctx context.Context, columns, rows int) error
	CloseStdin(ctx context.Context) error
	Kill(ctx context.Context) error
}
