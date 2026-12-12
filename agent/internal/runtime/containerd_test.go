package runtime

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/containerd/containerd/v2/core/containers"
	"github.com/containerd/containerd/v2/pkg/namespaces"
	"github.com/containerd/containerd/v2/pkg/oci"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"
	"github.com/opencontainers/runtime-spec/specs-go"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// The hello's runtime facts: none before install step 8 made containerd's socket, and unhealthy, with the version it
// last answered with, while containerd does not answer.
func TestRuntimeFactsSayWhetherContainerdIsThereAndAnswers(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "containerd.sock")
	c := &Containerd{Address: socket}
	defer c.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if facts := c.Facts(ctx); facts != nil {
		t.Fatalf("without a socket: %+v", facts)
	}
	if err := os.WriteFile(socket, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if facts := c.Facts(ctx); facts == nil || facts.Healthy || facts.ContainerdVersion != "" {
		t.Fatalf("not answering: %+v", facts)
	}
	c.version = "v2.4.3"
	if facts := c.Facts(ctx); facts == nil || facts.Healthy || facts.ContainerdVersion != "v2.4.3" {
		t.Fatalf("not answering after an answer: %+v", facts)
	}
}

// Every container sees its own cgroup, read-only, in a cgroup namespace of its own: a Replica reads its
// memory limit there, and a build's rootless BuildKit runs a RUN step only with the cgroup v2 hierarchy mounted.
func TestEveryContainerSeesItsOwnCgroupReadOnly(t *testing.T) {
	ctx := namespaces.WithNamespace(context.Background(), Namespace)
	limit := int64(64 << 20)
	for name, create := range map[string]Create{
		"a Replica":         {ID: "r1", Spec: v1.RuntimeSpec{Image: "app", Resources: v1.Resources{MemoryLimitBytes: &limit}}},
		"a build":           {ID: "b1", Spec: v1.RuntimeSpec{Image: "buildkit"}, Unconfined: true},
		"a system workload": {ID: "fastploy-registry", Spec: v1.RuntimeSpec{Image: "registry"}, HostNetwork: true},
	} {
		spec, err := oci.GenerateSpecWithPlatform(ctx, nil, "linux/amd64", &containers.Container{ID: create.ID},
			containerOpts(ocispec.Image{}, create)...)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(spec.Linux.Namespaces, func(ns specs.LinuxNamespace) bool {
			return ns.Type == specs.CgroupNamespace && ns.Path == ""
		}) {
			t.Errorf("%s has no cgroup namespace of its own: %+v", name, spec.Linux.Namespaces)
		}
		mounted := slices.IndexFunc(spec.Mounts, func(m specs.Mount) bool { return m.Destination == "/sys/fs/cgroup" })
		if mounted < 0 || spec.Mounts[mounted].Type != "cgroup" || !slices.Contains(spec.Mounts[mounted].Options, "ro") {
			t.Errorf("%s does not mount its cgroup read-only: %+v", name, spec.Mounts)
		}
	}
}

// BuildKit keeps each build step's processes apart in a process namespace with a /proc of its own, which the kernel
// refuses inside a container whose /proc is partly hidden. Every other container's stays hidden.
func TestOnlyABuildsContainerSeesAllOfProc(t *testing.T) {
	ctx := namespaces.WithNamespace(context.Background(), Namespace)
	for name, unconfined := range map[string]bool{"a build": true, "a Replica": false} {
		spec, err := oci.GenerateSpecWithPlatform(ctx, nil, "linux/amd64", &containers.Container{ID: "c1"},
			containerOpts(ocispec.Image{}, Create{ID: "c1", Spec: v1.RuntimeSpec{Image: "app"}, Unconfined: unconfined})...)
		if err != nil {
			t.Fatal(err)
		}
		hidden := len(spec.Linux.MaskedPaths) > 0 && len(spec.Linux.ReadonlyPaths) > 0
		if partly := len(spec.Linux.MaskedPaths) > 0 || len(spec.Linux.ReadonlyPaths) > 0; hidden == unconfined ||
			partly != hidden {
			t.Errorf("%s: masked %v, read-only %v", name, spec.Linux.MaskedPaths, spec.Linux.ReadonlyPaths)
		}
	}
}

// A container keeps the image's /run: PostgreSQL's image has /run/postgresql there, owned by the user it
// runs as, which an empty tmpfs from containerd's default spec would hide.
func TestEveryContainerKeepsItsImagesRun(t *testing.T) {
	ctx := namespaces.WithNamespace(context.Background(), Namespace)
	spec, err := oci.GenerateSpecWithPlatform(ctx, nil, "linux/amd64", &containers.Container{ID: "r1"},
		containerOpts(ocispec.Image{}, Create{ID: "r1", Spec: v1.RuntimeSpec{Image: "postgres"}})...)
	if err != nil {
		t.Fatal(err)
	}
	if slices.ContainsFunc(spec.Mounts, func(m specs.Mount) bool { return m.Destination == "/run" }) {
		t.Errorf("a mount hides the image's /run: %+v", spec.Mounts)
	}
}

// A container may open as many files as under Docker: containerd's default spec allows 1024, so Redis cut its
// clients to 992 and a busy App ran out of sockets.
func TestEveryContainerMayOpenAsManyFilesAsUnderDocker(t *testing.T) {
	ctx := namespaces.WithNamespace(context.Background(), Namespace)
	spec, err := oci.GenerateSpecWithPlatform(ctx, nil, "linux/amd64", &containers.Container{ID: "r1"},
		containerOpts(ocispec.Image{}, Create{ID: "r1", Spec: v1.RuntimeSpec{Image: "redis"}})...)
	if err != nil {
		t.Fatal(err)
	}
	want := specs.POSIXRlimit{Type: "RLIMIT_NOFILE", Hard: openFiles, Soft: openFiles}
	if !slices.Contains(spec.Process.Rlimits, want) {
		t.Errorf("rlimits %+v, want %+v", spec.Process.Rlimits, want)
	}
}

// As under Docker, a container on a network namespace of its own lets a process that is not root listen on port 80:
// a Node image that runs as its user crashed with EACCES on the port its Domain targets. A system workload on the
// Server's network leaves the Server's parameter alone.
func TestAContainerThatIsNotRootMayListenOnAnyPortOfItsOwnNetwork(t *testing.T) {
	ctx := namespaces.WithNamespace(context.Background(), Namespace)
	for name, create := range map[string]Create{
		"a Replica":         {ID: "r1", Spec: v1.RuntimeSpec{Image: "app"}},
		"a sidecar":         {ID: "s1", Spec: v1.RuntimeSpec{Image: "app"}, JoinNetwork: "/proc/1/ns/net"},
		"a system workload": {ID: "fastploy-registry", Spec: v1.RuntimeSpec{Image: "registry"}, HostNetwork: true},
	} {
		spec, err := oci.GenerateSpecWithPlatform(ctx, nil, "linux/amd64", &containers.Container{ID: create.ID},
			containerOpts(ocispec.Image{}, create)...)
		if err != nil {
			t.Fatal(err)
		}
		value, set := spec.Linux.Sysctl["net.ipv4.ip_unprivileged_port_start"]
		if create.HostNetwork == set || set && value != "0" {
			t.Errorf("%s: sysctls %v", name, spec.Linux.Sysctl)
		}
	}
}
