package runtime

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/containerd/containerd/api/types/runc/options"
	containerd "github.com/containerd/containerd/v2/client"
	"github.com/containerd/containerd/v2/contrib/seccomp"
	"github.com/containerd/containerd/v2/core/containers"
	"github.com/containerd/containerd/v2/core/images"
	"github.com/containerd/containerd/v2/core/remotes"
	"github.com/containerd/containerd/v2/core/remotes/docker"
	"github.com/containerd/containerd/v2/core/snapshots"
	"github.com/containerd/containerd/v2/pkg/cio"
	"github.com/containerd/containerd/v2/pkg/oci"
	"github.com/containerd/errdefs"
	"github.com/opencontainers/image-spec/identity"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"
	"github.com/opencontainers/runtime-spec/specs-go"

	"github.com/fastploy/fastploy/agent/internal/initproc"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	snapshotter = "overlayfs"
	runcRuntime = "io.containerd.runc.v2"
	// cpuPeriod is cpu.max's period, in microseconds: the kernel's default.
	cpuPeriod = 100_000
)

// oomScoreAdj makes the kernel's out-of-memory killer take builds first, then previews, then production.
var oomScoreAdj = map[v1.Priority]int{v1.PriorityProduction: 100, v1.PriorityPreview: 500, v1.PriorityBuild: 900}

// Containerd is the Runtime on Fastploy's own containerd (fastploy-containerd.service, its own root and socket).
type Containerd struct {
	// Address is containerd's socket, /run/fastploy/containerd.sock.
	Address string
	// Logger is the binary containerd's shim starts for each run's log: the Agent itself, `<Logger> logger <Logs>`.
	Logger string
	Logs   string
	// FIFOs is where exec's pipes are made.
	FIFOs string
	// Checks is where the runtime check makes its container's empty root filesystem (check.go).
	Checks string
	// Cgroups is the cgroup v2 directory of Fastploy's containers.
	Cgroups string
	// Runc is runc's state directory for the containers, Fastploy's own rather than the shim's default under
	// /run/containerd, which a distribution's containerd owns.
	Runc string
	// Network attaches each task to the container network before it starts; without one a container has only its
	// loopback.
	Network Network
	// Admit gives the container's address its Replica's App and Environment in the Traffic rules before its process
	// runs (netstack.Private.Admit); nil admits nothing.
	Admit func(ctx context.Context, address netip.Addr, member v1.Member) error
	// Registry is where the Compute's registry answers now, as `address:port` on wg0 (the network document's), or
	// empty while this Server does not know: images named on ComputeRegistry are pulled from there.
	Registry func() string

	mu     sync.Mutex
	client *containerd.Client
	// version is the containerd version that last answered, which the facts keep while it does not.
	version string
}

// SystemContainerd is the running Server's.
func SystemContainerd(logger string) *Containerd {
	return &Containerd{Address: SystemInstallPaths().Socket, Logger: logger, Logs: SystemLogs().Directory,
		FIFOs: "/run/fastploy/fifo", Checks: "/run/fastploy/check", Cgroups: CgroupRoot,
		Runc: SystemInstallPaths().Runc}
}

// connected is the client, connected at the first call, so the Agent starts while containerd is not up yet.
func (c *Containerd) connected() (*containerd.Client, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.client != nil {
		return c.client, nil
	}
	client, err := containerd.New(c.Address, containerd.WithDefaultNamespace(Namespace),
		containerd.WithTimeout(5*time.Second))
	if err != nil {
		return nil, err
	}
	c.client = client
	return client, nil
}

// Close closes the connection; the containers keep running.
func (c *Containerd) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.client == nil {
		return nil
	}
	err := c.client.Close()
	c.client = nil
	return err
}

func (c *Containerd) Healthy(ctx context.Context) error {
	client, err := c.connected()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, err = client.Version(ctx)
	return err
}

// Facts are the hello's runtime facts: nil while containerd's socket is absent, before install step 8 or after an
// uninstall, else containerd's version and whether it answers within 5 seconds.
func (c *Containerd) Facts(ctx context.Context) *v1.RuntimeFacts {
	if _, err := os.Stat(c.Address); err != nil {
		return nil
	}
	client, err := c.connected()
	if err == nil {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		var version containerd.Version
		if version, err = client.Version(ctx); err == nil {
			c.mu.Lock()
			c.version = version.Version
			c.mu.Unlock()
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return &v1.RuntimeFacts{ContainerdVersion: c.version, Healthy: err == nil}
}

func (c *Containerd) Pull(ctx context.Context, ref string, credential *v1.RegistryCredential) error {
	client, err := c.connected()
	if err != nil {
		return err
	}
	image, err := client.GetImage(ctx, ref)
	if errdefs.IsNotFound(err) {
		_, err = client.Pull(ctx, ref, containerd.WithPullUnpack, containerd.WithPullSnapshotter(snapshotter),
			containerd.WithResolver(resolver(credential, c.Registry)))
		if err != nil && onComputeRegistry(ref) {
			return computeRegistryRefusal(ctx, c.Registry, credential, err)
		}
		return err
	}
	if err != nil {
		return err
	}
	unpacked, err := image.IsUnpacked(ctx, snapshotter)
	if err == nil && !unpacked {
		err = image.Unpack(ctx, snapshotter)
	}
	return err
}

// View pulls the image, without a credential (the extension images are in the Compute registry's shared repository,
// which every Server may read), and makes a read-only view of its
// root filesystem in the snapshotter under key, labelled as a root of containerd's garbage collection so the view and
// the image's layers stay until RemoveView. A view that exists is answered again.
func (c *Containerd) View(ctx context.Context, ref, key string) ([]HostMount, error) {
	client, err := c.connected()
	if err != nil {
		return nil, err
	}
	if err := c.Pull(ctx, ref, nil); err != nil {
		return nil, fmt.Errorf("pulling: %w", err)
	}
	image, err := client.GetImage(ctx, ref)
	if err != nil {
		return nil, err
	}
	layers, err := image.RootFS(ctx)
	if err != nil {
		return nil, err
	}
	service := client.SnapshotService(snapshotter)
	mounts, err := service.View(ctx, key, identity.ChainID(layers).String(),
		snapshots.WithLabels(map[string]string{"containerd.io/gc.root": time.Now().UTC().Format(time.RFC3339)}))
	if errdefs.IsAlreadyExists(err) {
		mounts, err = service.Mounts(ctx, key)
	}
	if err != nil {
		return nil, err
	}
	out := make([]HostMount, len(mounts))
	for i, mount := range mounts {
		out[i] = HostMount{Type: mount.Type, Source: mount.Source, Options: mount.Options}
	}
	return out, nil
}

func (c *Containerd) RemoveView(ctx context.Context, key string) error {
	client, err := c.connected()
	if err != nil {
		return err
	}
	err = client.SnapshotService(snapshotter).Remove(ctx, key)
	if errdefs.IsNotFound(err) {
		return nil
	}
	return err
}

func (c *Containerd) Views(ctx context.Context, prefix string) ([]string, error) {
	client, err := c.connected()
	if err != nil {
		return nil, err
	}
	var keys []string
	err = client.SnapshotService(snapshotter).Walk(ctx, func(_ context.Context, info snapshots.Info) error {
		if info.Kind == snapshots.KindView && strings.HasPrefix(info.Name, prefix) {
			keys = append(keys, info.Name)
		}
		return nil
	})
	return keys, err
}

// resolver reaches registries over HTTPS (plain HTTP on the loopback only), answering a registry's challenge with the
// credential when its host is the credential's. The Compute's registry is reached where registry says, over wg0 in
// plain HTTP, which WireGuard encrypts (computeRegistryHosts). The credential lives in memory for the pull only.
func resolver(credential *v1.RegistryCredential, registry func() string) remotes.Resolver {
	var authorizer []docker.AuthorizerOpt
	if credential != nil {
		authorizer = append(authorizer, docker.WithAuthCreds(func(host string) (string, string, error) {
			if sameRegistry(host, credential.Host) {
				return credential.Username, credential.Password, nil
			}
			return "", "", nil
		}))
	}
	defaults := docker.ConfigureDefaultRegistries(docker.WithClient(pullClient), docker.WithPlainHTTP(docker.MatchLocalhost),
		docker.WithAuthorizer(docker.NewDockerAuthorizer(authorizer...)))
	return docker.NewResolver(docker.ResolverOptions{Hosts: computeRegistryHosts(defaults, credential, registry)})
}

// sameRegistry says whether the host a pull reaches is the credential's registry; Docker Hub answers on
// registry-1.docker.io for docker.io.
func sameRegistry(host, registry string) bool {
	if host == registry {
		return true
	}
	return host == "registry-1.docker.io" && (registry == "docker.io" || registry == "index.docker.io")
}

func (c *Containerd) List(ctx context.Context) ([]Container, error) {
	client, err := c.connected()
	if err != nil {
		return nil, err
	}
	// Replicas' containers, tasks' with their sidecars', and builds': containerd ORs its filters.
	found, err := client.Containers(ctx, fmt.Sprintf("labels.%q", LabelReplica), fmt.Sprintf("labels.%q", LabelTask),
		fmt.Sprintf("labels.%q", LabelSidecar), fmt.Sprintf("labels.%q", LabelBuild))
	if err != nil {
		return nil, err
	}
	out := make([]Container, 0, len(found))
	for _, container := range found {
		info, err := container.Info(ctx, containerd.WithoutRefreshedMetadata)
		if err != nil {
			continue
		}
		out = append(out, c.observe(ctx, container, info))
	}
	return out, nil
}

func (c *Containerd) observe(ctx context.Context, container containerd.Container, info containers.Container) Container {
	observed := Container{ID: info.ID, Labels: info.Labels, Task: TaskNone}
	task, err := container.Task(ctx, nil)
	if errdefs.IsNotFound(err) {
		return observed
	}
	observed.Task = TaskUnknown
	if err != nil {
		return observed
	}
	status, err := task.Status(ctx)
	if errdefs.IsNotFound(err) {
		observed.Task = TaskNone
	}
	if err != nil {
		return observed
	}
	switch status.Status {
	case containerd.Running, containerd.Paused, containerd.Pausing:
		observed.Task, observed.PID = TaskRunning, int(task.Pid())
	case containerd.Stopped:
		observed.Task = TaskStopped
		observed.Exit = &Exit{Code: int(status.ExitStatus), At: status.ExitTime, OOMKilled: c.oomKilled(info.ID)}
	case containerd.Created:
		observed.Task = TaskNone
	case containerd.Unknown:
		// containerd gives a task's shim two seconds to answer.
	}
	return observed
}

func (c *Containerd) Images(ctx context.Context) ([]Image, error) {
	client, err := c.connected()
	if err != nil {
		return nil, err
	}
	found, err := client.ImageService().List(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]Image, 0, len(found))
	for _, image := range found {
		out = append(out, Image{Name: image.Name, Created: image.CreatedAt})
	}
	return out, nil
}

func (c *Containerd) ContainerImages(ctx context.Context) (map[string]string, error) {
	client, err := c.connected()
	if err != nil {
		return nil, err
	}
	found, err := client.ContainerService().List(ctx)
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(found))
	for _, container := range found {
		out[container.ID] = container.Image
	}
	return out, nil
}

func (c *Containerd) RemoveImage(ctx context.Context, name string) error {
	client, err := c.connected()
	if err != nil {
		return err
	}
	err = client.ImageService().Delete(ctx, name, images.SynchronousDelete())
	if errdefs.IsNotFound(err) {
		return nil
	}
	return err
}

func (c *Containerd) Create(ctx context.Context, create Create) error {
	client, err := c.connected()
	if err != nil {
		return err
	}
	image, err := client.GetImage(ctx, create.Spec.Image)
	if err != nil {
		return err
	}
	config, err := image.Spec(ctx)
	if err != nil {
		return fmt.Errorf("the image's configuration: %w", err)
	}
	if c.Network != nil && !create.HostNetwork {
		// The container asks the Server's resolver, whatever resolv.conf its image has.
		if create.ResolvConf, err = c.Network.ResolvConf(); err != nil {
			return fmt.Errorf("the container network: %w", err)
		}
	}
	_, err = client.NewContainer(ctx, create.ID,
		containerd.WithImage(image),
		containerd.WithSnapshotter(snapshotter),
		containerd.WithNewSnapshot(create.ID, image),
		containerd.WithContainerLabels(create.Labels),
		containerd.WithImageStopSignal(image, "SIGTERM"),
		containerd.WithRuntime(runcRuntime, &options.Options{Root: c.Runc}),
		containerd.WithNewSpec(specOpts(image, config, create)...),
	)
	return err
}

// specOpts are a container's OCI spec: the image's configuration, then containerOpts.
func specOpts(image oci.Image, config ocispec.Image, create Create) []oci.SpecOpts {
	return append([]oci.SpecOpts{oci.WithImageConfig(image)}, containerOpts(config, create)...)
}

// cgroupMount is the container's own cgroup, read-only, as a Pod's: in its cgroup namespace, /sys/fs/cgroup is the
// container's cgroup, so it reads its limits (memory.max) there, and rootless BuildKit's runc finds the cgroup v2
// hierarchy it needs to run a RUN step ("no cgroup mount found in mountinfo" without it).
var cgroupMount = specs.Mount{Destination: "/sys/fs/cgroup", Type: "cgroup", Source: "cgroup",
	Options: []string{"nosuid", "noexec", "nodev", "relatime", "ro"}}

// containerOpts are what a container's spec adds to its image's configuration: the command, the user, the limits and
// Fastploy's security defaults.
func containerOpts(config ocispec.Image, create Create) []oci.SpecOpts {
	spec := create.Spec
	args := processArgs(config.Config, spec.Command, spec.Args)
	if create.Init != "" {
		args = append([]string{initproc.Path}, args...)
	}
	opts := []oci.SpecOpts{
		oci.WithProcessArgs(args...),
		oci.WithLinuxNamespace(specs.LinuxNamespace{Type: specs.CgroupNamespace}),
		// containerd's default spec puts an empty tmpfs on /run, as CRI never does: it hides what the image has there,
		// such as PostgreSQL's /run/postgresql, owned by the user the image runs as.
		oci.WithoutRunMount,
		oci.WithMounts(append([]specs.Mount{cgroupMount}, bindMounts(create)...)),
		oci.WithHostname(create.ID),
		oci.WithDroppedCapabilities([]string{"CAP_NET_RAW"}),
		withOOMScoreAdj(oomScoreAdj[create.Priority]),
	}
	if create.Unconfined {
		// containerd's default spec sets no_new_privs, which keeps rootless BuildKit's newuidmap from its file caps, and
		// hides parts of /proc, without which the kernel refuses BuildKit the /proc of its own that keeps each build
		// step's processes apart.
		opts = append(opts, oci.WithNewPrivileges, oci.WithMaskedPaths(nil), oci.WithReadonlyPaths(nil))
	} else {
		opts = append(opts, oci.WithNoNewPrivileges, seccomp.WithDefaultProfile())
	}
	if create.AppArmorProfile != "" {
		opts = append(opts, withAppArmorProfile(create.AppArmorProfile))
	}
	if create.HostNetwork {
		// A system workload of the Agent's own, such as the Compute's registry, on the Server's network.
		opts = append(opts, oci.WithHostNamespace(specs.NetworkNamespace), oci.WithHostHostsFile,
			oci.WithHostResolvconf)
	}
	if create.JoinNetwork != "" {
		// A task's sidecar, in its task's network namespace: the two reach each other on 127.0.0.1.
		opts = append(opts, oci.WithLinuxNamespace(specs.LinuxNamespace{Type: specs.NetworkNamespace,
			Path: create.JoinNetwork}))
	}
	if len(create.Env) > 0 {
		opts = append(opts, oci.WithEnv(create.Env))
	}
	if spec.WorkingDir != nil {
		opts = append(opts, oci.WithProcessCwd(*spec.WorkingDir))
	}
	if spec.User != nil {
		opts = append(opts, oci.WithUIDGID(uint32(spec.User.UID), uint32(spec.User.GID)))
	}
	pids := int64(defaultPids)
	if spec.Resources.PidsLimit != nil {
		pids = int64(*spec.Resources.PidsLimit)
	}
	opts = append(opts, oci.WithPidsLimit(pids))
	if spec.Resources.MemoryLimitBytes != nil {
		opts = append(opts, oci.WithMemoryLimit(uint64(*spec.Resources.MemoryLimitBytes)))
	}
	if spec.Resources.CPULimitMillis != nil {
		opts = append(opts, oci.WithCPUCFS(int64(*spec.Resources.CPULimitMillis)*cpuPeriod/1000, cpuPeriod))
	}
	if spec.Resources.CPUReservationMillis != nil {
		opts = append(opts, oci.WithCPUShares(max(2, uint64(*spec.Resources.CPUReservationMillis)*1024/1000)))
	}
	return opts
}

// bindMounts are fastploy-init, the resolver's resolv.conf and the sealed bundle's files from tmpfs, each read-only, and
// the volumes from their staging directories, and the image mounts' directory. Only their paths reach the container's spec, which containerd keeps on
// disk; their contents never do.
func bindMounts(create Create) []specs.Mount {
	var mounts []specs.Mount
	if create.Init != "" {
		mounts = append(mounts, specs.Mount{Destination: initproc.Path, Type: "bind", Source: create.Init,
			Options: []string{"rbind", "ro", "nosuid", "nodev"}})
	}
	if create.ResolvConf != "" {
		mounts = append(mounts, specs.Mount{Destination: "/etc/resolv.conf", Type: "bind", Source: create.ResolvConf,
			Options: []string{"rbind", "ro", "nosuid", "nodev", "noexec"}})
	}
	for _, mount := range create.Mounts {
		options := []string{"rbind", "ro", "nosuid", "nodev", "noexec"}
		if mount.Images {
			// Shared libraries load from the images, and an image mounted later reaches the container (rslave).
			options = []string{"rbind", "ro", "nosuid", "nodev", "rslave"}
		}
		if mount.Volume {
			options = []string{"rbind", "rw", "nosuid", "nodev"}
			if mount.ReadOnly {
				options[1] = "ro"
			}
		}
		mounts = append(mounts, specs.Mount{Destination: mount.Destination, Type: "bind", Source: mount.Source,
			Options: options})
	}
	return mounts
}

// withAppArmorProfile runs the container's processes under a profile already loaded.
func withAppArmorProfile(profile string) oci.SpecOpts {
	return func(_ context.Context, _ oci.Client, _ *containers.Container, s *oci.Spec) error {
		if s.Process == nil {
			s.Process = &specs.Process{}
		}
		s.Process.ApparmorProfile = profile
		return nil
	}
}

func withOOMScoreAdj(score int) oci.SpecOpts {
	return func(_ context.Context, _ oci.Client, _ *containers.Container, s *oci.Spec) error {
		if s.Process == nil {
			s.Process = &specs.Process{}
		}
		s.Process.OOMScoreAdj = &score
		return nil
	}
}

// processArgs is what a Pod runs: command replaces the entrypoint and args the command; with only args, the
// entrypoint runs with them.
func processArgs(config ocispec.ImageConfig, command, args *[]string) []string {
	switch {
	case command != nil && args != nil:
		return append(append([]string{}, *command...), *args...)
	case command != nil:
		return *command
	case args != nil:
		return append(append([]string{}, config.Entrypoint...), *args...)
	}
	return append(append([]string{}, config.Entrypoint...), config.Cmd...)
}

func (c *Containerd) Start(ctx context.Context, id string) (Started, error) {
	client, err := c.connected()
	if err != nil {
		return Started{}, err
	}
	container, err := client.LoadContainer(ctx, id)
	if err != nil {
		return Started{}, err
	}
	if old, err := container.Task(ctx, nil); err == nil {
		if _, err := old.Delete(ctx, containerd.WithProcessKill); err != nil && !errdefs.IsNotFound(err) {
			return Started{}, fmt.Errorf("the previous run: %w", err)
		}
	}
	task, err := container.NewTask(ctx, cio.BinaryIO(c.Logger, map[string]string{"logger": c.Logs}))
	if err != nil {
		return Started{}, err
	}
	started := Started{PID: int(task.Pid())}
	if started.Address, err = c.attach(ctx, container, started.PID); err == nil {
		err = task.Start(ctx)
	}
	if err != nil {
		_, _ = task.Delete(context.WithoutCancel(ctx), containerd.WithProcessKill)
		return Started{}, err
	}
	return started, nil
}

// attach connects the created task's network namespace, before its process runs, to the container network, keeping
// the address its label names when it is free, and labels the container with the address it took.
func (c *Containerd) attach(ctx context.Context, container containerd.Container, pid int) (string, error) {
	if c.Network == nil {
		return "", nil
	}
	labels, err := container.Labels(ctx)
	if err != nil {
		return "", err
	}
	if labels[LabelNetwork] == NetworkHost || labels[LabelNetwork] == NetworkJoined {
		return "", nil
	}
	preferred, _ := netip.ParseAddr(labels[LabelAddress])
	address, err := c.Network.Attach(ctx, container.ID(), fmt.Sprintf("/proc/%d/ns/net", pid), preferred)
	if err != nil {
		return "", fmt.Errorf("the container network: %w", err)
	}
	if _, err := container.SetLabels(ctx, map[string]string{LabelAddress: address.String()}); err != nil {
		return "", err
	}
	if c.Admit != nil {
		role := labels[LabelRole]
		if role == "" {
			role = v1.RoleApp
		}
		member := v1.Member{App: labels[LabelApp], Environment: labels[LabelEnvironment], Role: role}
		if err := c.Admit(ctx, address, member); err != nil {
			return "", fmt.Errorf("the Traffic rules: %w", err)
		}
	}
	return address.String(), nil
}

func (c *Containerd) task(ctx context.Context, id string) (containerd.Task, error) {
	client, err := c.connected()
	if err != nil {
		return nil, err
	}
	container, err := client.LoadContainer(ctx, id)
	if errdefs.IsNotFound(err) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	task, err := container.Task(ctx, nil)
	if errdefs.IsNotFound(err) {
		return nil, ErrNotFound
	}
	return task, err
}

func (c *Containerd) Wait(ctx context.Context, id string) (<-chan Exit, error) {
	task, err := c.task(ctx, id)
	if err != nil {
		return nil, err
	}
	statuses, err := task.Wait(ctx)
	if err != nil {
		return nil, err
	}
	exits := make(chan Exit, 1)
	go func() {
		gone := false
		for {
			status, ok := <-statuses
			if ctx.Err() != nil {
				return
			}
			if ok && status.Error() == nil {
				code, at, _ := status.Result()
				exits <- Exit{Code: int(code), At: at, OOMKilled: c.oomKilled(id), Unknown: gone}
				return
			}
			// containerd went away, as a restart or an upgrade of it does, which the shim and the container outlive:
			// the task is waited for again once containerd answers, and an exit meanwhile is reported then.
			if statuses, gone = c.waitAgain(ctx, id); statuses == nil {
				return
			}
		}
	}()
	return exits, nil
}

// reconnectEvery spaces the tries to wait for a task again while containerd is away.
const reconnectEvery = time.Second

// waitAgain waits for a task again once containerd answers, nil once ctx ends. A task that ended and was deleted while
// containerd was away, which only a restart of its shim does, is gone: it reads as an exit with containerd's unknown
// status.
func (c *Containerd) waitAgain(ctx context.Context, id string) (statuses <-chan containerd.ExitStatus, gone bool) {
	for {
		task, err := c.task(ctx, id)
		if errors.Is(err, ErrNotFound) {
			unknown := make(chan containerd.ExitStatus, 1)
			unknown <- *containerd.NewExitStatus(containerd.UnknownExitStatus, time.Now(), nil)
			return unknown, true
		}
		if err == nil {
			if statuses, err := task.Wait(ctx); err == nil {
				return statuses, false
			}
		}
		select {
		case <-ctx.Done():
			return nil, false
		case <-time.After(reconnectEvery):
		}
	}
}

// oomKilled reads the oom_kill count of a container's cgroup, which lives until its task is deleted.
func (c *Containerd) oomKilled(id string) bool {
	return c.oomKills(id) > 0
}

// oomKills is how many processes the kernel killed for the memory of a container's cgroup.
func (c *Containerd) oomKills(id string) int64 {
	data, err := os.ReadFile(filepath.Join(c.Cgroups, id, "memory.events"))
	if err != nil {
		return 0
	}
	return cgroupValue(string(data), "oom_kill")
}

func (c *Containerd) Signal(ctx context.Context, id string, signal syscall.Signal) error {
	task, err := c.task(ctx, id)
	if err != nil {
		return err
	}
	if signal == ImageStopSignal {
		client, err := c.connected()
		if err != nil {
			return err
		}
		container, err := client.LoadContainer(ctx, id)
		if err != nil {
			return err
		}
		// The label WithImageStopSignal wrote at Create; a container made before it stops with SIGTERM.
		if signal, err = containerd.GetStopSignal(ctx, container, syscall.SIGTERM); err != nil {
			return err
		}
	}
	return task.Kill(ctx, signal)
}

// Get is one container as the runtime holds it, by its ID, whatever its labels; ErrNotFound when there is none.
func (c *Containerd) Get(ctx context.Context, id string) (Container, error) {
	client, err := c.connected()
	if err != nil {
		return Container{}, err
	}
	container, err := client.LoadContainer(ctx, id)
	if errdefs.IsNotFound(err) {
		return Container{}, ErrNotFound
	}
	if err != nil {
		return Container{}, err
	}
	info, err := container.Info(ctx, containerd.WithoutRefreshedMetadata)
	if err != nil {
		return Container{}, err
	}
	return c.observe(ctx, container, info), nil
}

func (c *Containerd) Kill(id string) error {
	err := os.WriteFile(filepath.Join(c.Cgroups, id, "cgroup.kill"), []byte("1"), 0)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

func (c *Containerd) Remove(ctx context.Context, id string) error {
	client, err := c.connected()
	if err != nil {
		return err
	}
	container, err := client.LoadContainer(ctx, id)
	if errdefs.IsNotFound(err) {
		return nil
	}
	if err != nil {
		return err
	}
	return removeContainer(ctx, container)
}

// removeContainer deletes a container's task, killing its process, and the container with its snapshot. A task
// containerd cannot read keeps both: its process may run, and without its container nothing would find it again.
func removeContainer(ctx context.Context, container containerd.Container) error {
	task, err := container.Task(ctx, nil)
	if err != nil && !errdefs.IsNotFound(err) {
		return err
	}
	if err == nil {
		if _, err := task.Delete(ctx, containerd.WithProcessKill); err != nil && !errdefs.IsNotFound(err) {
			return err
		}
	}
	err = container.Delete(ctx, containerd.WithSnapshotCleanup)
	if errdefs.IsNotFound(err) {
		return nil
	}
	return err
}

func (c *Containerd) Exec(ctx context.Context, id string, process ExecProcess) (Process, error) {
	task, err := c.task(ctx, id)
	if err != nil {
		return nil, err
	}
	client, err := c.connected()
	if err != nil {
		return nil, err
	}
	container, err := client.LoadContainer(ctx, id)
	if err != nil {
		return nil, err
	}
	spec, err := container.Spec(ctx)
	if err != nil {
		return nil, err
	}
	processSpec := *spec.Process
	processSpec.Args, processSpec.Terminal = process.Command, process.TTY
	processSpec.Env = initproc.MergeEnv(processSpec.Env, process.Env)
	if process.TTY {
		processSpec.ConsoleSize = nil
	}
	opts := []cio.Opt{cio.WithStreams(process.Stdin, process.Stdout, process.Stderr), cio.WithFIFODir(c.FIFOs)}
	if process.TTY {
		opts = append(opts, cio.WithTerminal)
	}
	if err := os.MkdirAll(c.FIFOs, 0o700); err != nil {
		return nil, err
	}
	execID, err := randomID()
	if err != nil {
		return nil, err
	}
	// An exec'd process runs in the container's cgroup: a kill for memory while it runs counts there.
	oomKillsBefore := c.oomKills(id)
	exec, err := task.Exec(ctx, execID, &processSpec, cio.NewCreator(opts...))
	if err != nil {
		return nil, err
	}
	statuses, err := exec.Wait(ctx)
	if err != nil {
		_, _ = exec.Delete(context.WithoutCancel(ctx))
		return nil, err
	}
	if err := exec.Start(ctx); err != nil {
		_, _ = exec.Delete(context.WithoutCancel(ctx))
		return nil, err
	}
	return &execProcess{process: exec, statuses: statuses, oomKills: func() int64 { return c.oomKills(id) },
		oomKillsBefore: oomKillsBefore}, nil
}

func randomID() (string, error) {
	raw := make([]byte, 8)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	return "exec-" + hex.EncodeToString(raw), nil
}

type execProcess struct {
	process        containerd.Process
	statuses       <-chan containerd.ExitStatus
	oomKills       func() int64
	oomKillsBefore int64
	oomKilled      bool
}

func (p *execProcess) Wait(ctx context.Context) (int, error) {
	select {
	case status := <-p.statuses:
		code, _, err := status.Result()
		p.process.IO().Wait()
		_, _ = p.process.Delete(context.WithoutCancel(ctx))
		if err != nil {
			return -1, err
		}
		// SIGKILL while the cgroup's count of kills for memory rose: the kernel killed it, maybe for another
		// process's memory in the same container, which reads the same to the one who ran it.
		p.oomKilled = code == 128+uint32(syscall.SIGKILL) && p.oomKills() > p.oomKillsBefore
		return int(code), nil
	case <-ctx.Done():
		return -1, ctx.Err()
	}
}

func (p *execProcess) OOMKilled() bool { return p.oomKilled }

func (p *execProcess) Resize(ctx context.Context, columns, rows int) error {
	return p.process.Resize(ctx, uint32(columns), uint32(rows))
}

func (p *execProcess) CloseStdin(ctx context.Context) error {
	return p.process.CloseIO(ctx, containerd.WithStdinCloser)
}

func (p *execProcess) Kill(ctx context.Context) error {
	err := p.process.Kill(ctx, syscall.SIGKILL)
	if errors.Is(err, errdefs.ErrNotFound) {
		return nil
	}
	return err
}
