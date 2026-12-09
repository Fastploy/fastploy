//go:build integration

package runtime

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/containerd/containerd/v2/core/runtime/v2/logging"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// These tests run real containerd, runc and the shim from where install step 8 puts them (/usr/local/lib/fastploy/bin,
// or FASTPLOY_RUNTIME_BINARIES), as root in the go-integration guest or on a test-bed Server
// (`node tools/server-bundle.mjs runtime DIR` fetches them). The test binary is also the containers' logger: the shim
// starts it as `<test binary> logger <directory>`, as it starts the Agent on a Server.

const busybox = "docker.io/library/busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec"

var (
	integrationRuntime *Containerd
	// integrationPaths and integrationBinaries are the test containerd's root and state, and where its programs and
	// fastploy-init are.
	integrationPaths    InstallPaths
	integrationBinaries string
)

var restartContainerd func() error

func TestMain(m *testing.M) {
	if len(os.Args) == 3 && os.Args[1] == "logger" {
		logging.Run(func(_ context.Context, config *logging.Config, ready func() error) error {
			return RunLogger(os.Args[2], config.ID, config.Stdout, config.Stderr, ready)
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

// withContainerd starts containerd with its own root, state and socket under a temporary directory for the run.
func withContainerd(m *testing.M) (int, error) {
	binaries := os.Getenv("FASTPLOY_RUNTIME_BINARIES")
	if binaries == "" {
		binaries = SystemInstallPaths().Binaries
	}
	directory, err := os.MkdirTemp("", "fastploy-runtime-")
	if err != nil {
		return 0, err
	}
	defer os.RemoveAll(directory)
	paths := InstallPaths{Root: filepath.Join(directory, "root"), State: filepath.Join(directory, "state"),
		Socket: filepath.Join(directory, "containerd.sock")}
	integrationPaths, integrationBinaries = paths, binaries
	config := filepath.Join(directory, "config.toml")
	if err := os.WriteFile(config, []byte(paths.config()), 0o600); err != nil {
		return 0, err
	}
	logFile, err := os.Create(filepath.Join(directory, "containerd.log"))
	if err != nil {
		return 0, err
	}
	logger, err := os.Executable()
	if err != nil {
		return 0, err
	}
	integrationRuntime = &Containerd{Address: paths.Socket, Logger: logger, Logs: filepath.Join(directory, "logs"),
		FIFOs: filepath.Join(directory, "fifo"), Cgroups: CgroupRoot, Runc: filepath.Join(directory, "runc")}
	var daemon *exec.Cmd
	start := func() error {
		daemon = exec.Command(filepath.Join(binaries, "containerd"), "--config", config)
		daemon.Env = append(os.Environ(), "PATH="+binaries+":"+os.Getenv("PATH"))
		daemon.Stderr = logFile
		if err := daemon.Start(); err != nil {
			return err
		}
		ticker := time.NewTicker(200 * time.Millisecond)
		defer ticker.Stop()
		deadline := time.Now().Add(20 * time.Second)
		for integrationRuntime.Healthy(context.Background()) != nil {
			if time.Now().After(deadline) {
				log, _ := os.ReadFile(filepath.Join(directory, "containerd.log"))
				return fmt.Errorf("containerd did not answer: %s", log)
			}
			<-ticker.C
		}
		return nil
	}
	// restartContainerd ends containerd alone, as systemd's KillMode=process does, and starts it again: the shims and
	// their containers outlive it.
	restartContainerd = func() error {
		_ = daemon.Process.Signal(syscall.SIGTERM)
		_ = daemon.Wait()
		return start()
	}
	if err := start(); err != nil {
		return 0, err
	}
	defer func() { _ = daemon.Process.Kill(); _ = daemon.Wait() }()
	code := m.Run()
	cleanup(paths)
	return code, nil
}

// cleanup removes every container the tests left, so the next run starts empty.
func cleanup(InstallPaths) {
	ctx := context.Background()
	containers, _ := integrationRuntime.List(ctx)
	for _, container := range containers {
		_ = integrationRuntime.Remove(ctx, container.ID)
	}
	_ = integrationRuntime.Close()
}

func realReconciler(t *testing.T, store Store) *Reconciler {
	t.Helper()
	return &Reconciler{Runtime: integrationRuntime, Store: store, Logs: Logs{Directory: integrationRuntime.Logs},
		Every: 500 * time.Millisecond, Backoff: func(int) time.Duration { return 500 * time.Millisecond }}
}

func shellReplica(id, script string) v1.Replica {
	replica := testReplica(id)
	replica.Spec.Image = busybox
	replica.Spec.Command = &[]string{"sh", "-c", script}
	return replica
}

func within(t *testing.T, d time.Duration, what string, condition func() bool) {
	t.Helper()
	poll(t, d, 100*time.Millisecond, what, condition)
}

func TestACrashLoopRestartsWithTheCrashOutput(t *testing.T) {
	r := realReconciler(t, Store{Directory: t.TempDir()})
	runReconciler(t, r)
	apply(t, r, "1", shellReplica("it-crash", "echo starting; echo something broke >&2; exit 3"))
	within(t, 2*time.Minute, "two restarts", func() bool { return statusOf(r, "it-crash").Restarts >= 2 })
	exit := statusOf(r, "it-crash").LastExit
	// stdout and stderr are two pipes, so their lines may arrive in either order.
	if exit == nil || exit.Code != 3 || !strings.Contains(exit.Output, "starting\n") ||
		!strings.Contains(exit.Output, "something broke\n") {
		t.Fatalf("exit %+v", exit)
	}
	apply(t, r, "2")
	within(t, 30*time.Second, "it is removed", func() bool {
		containers, _ := integrationRuntime.List(context.Background())
		return len(containers) == 0
	})
}

func TestAnOOMKillIsReported(t *testing.T) {
	r := realReconciler(t, Store{Directory: t.TempDir()})
	runReconciler(t, r)
	replica := shellReplica("it-oom", "echo eating; head -c 268435456 /dev/zero | tail")
	limit := int64(16 << 20)
	replica.Spec.Resources.MemoryLimitBytes = &limit
	apply(t, r, "1", replica)
	within(t, time.Minute, "the OOM kill", func() bool {
		exit := statusOf(r, "it-oom").LastExit
		return exit != nil && exit.OOMKilled
	})
	apply(t, r, "2")
}

func TestAReplicaReadsItsOwnMemoryLimitFromItsCgroup(t *testing.T) {
	r := realReconciler(t, Store{Directory: t.TempDir()})
	runReconciler(t, r)
	replica := shellReplica("it-cgroup", "cat /sys/fs/cgroup/memory.max; exit 3")
	limit := int64(64 << 20)
	replica.Spec.Resources.MemoryLimitBytes = &limit
	apply(t, r, "1", replica)
	within(t, time.Minute, "its exit", func() bool { return statusOf(r, "it-cgroup").LastExit != nil })
	if exit := statusOf(r, "it-cgroup").LastExit; exit.Code != 3 || strings.TrimSpace(exit.Output) != "67108864" {
		t.Fatalf("exit %+v", exit)
	}
	apply(t, r, "2")
}

func TestARestartedAgentAdoptsTheContainerAndExecAndLogsWork(t *testing.T) {
	store := Store{Directory: t.TempDir()}
	first := realReconciler(t, store)
	stop := runReconciler(t, first)
	replica := shellReplica("it-adopt", "i=0; while true; do i=$((i+1)); echo tick $i; sleep 1; done")
	apply(t, first, "1", replica)
	within(t, time.Minute, "it runs", func() bool { return phaseOf(first, "it-adopt") == v1.PhaseRunning })
	before := pidOf(t, "it-adopt")
	stop()
	second := realReconciler(t, store)
	runReconciler(t, second)
	within(t, 30*time.Second, "it is adopted", func() bool { return phaseOf(second, "it-adopt") == v1.PhaseRunning })
	ticks := len(read(t, second.Logs, "it-adopt", LogQuery{Tail: -1}))
	within(t, 30*time.Second, "two more ticks", func() bool {
		return len(read(t, second.Logs, "it-adopt", LogQuery{Tail: -1})) >= ticks+2
	})
	if after := pidOf(t, "it-adopt"); after != before || statusOf(second, "it-adopt").Restarts != 0 {
		t.Fatalf("the container was restarted: pid %d then %d, %+v", before, after, statusOf(second, "it-adopt"))
	}
	var out limitedBuffer
	out.limit = 4096
	process, err := integrationRuntime.Exec(context.Background(), "it-adopt",
		ExecProcess{Command: []string{"sh", "-c", "echo from exec; exit 7"}, Stdout: &out, Stderr: &out})
	if err != nil {
		t.Fatal(err)
	}
	if code, err := process.Wait(context.Background()); err != nil || code != 7 || out.String() != "from exec\n" {
		t.Fatalf("exec: %d %v %q", code, err, out.String())
	}
	lines := read(t, second.Logs, "it-adopt", LogQuery{Tail: 3})
	if len(lines) != 3 || !strings.HasPrefix(lines[2], "stdout:tick ") {
		t.Fatalf("logs %v", lines)
	}
	apply(t, second, "2")
}

// containerd restarted or upgraded keeps every container, and the Agent keeps waiting for it rather than
// taking the lost connection for an exit.
func TestAContainerdRestartKeepsTheContainerRunning(t *testing.T) {
	r := realReconciler(t, Store{Directory: t.TempDir()})
	runReconciler(t, r)
	apply(t, r, "1", shellReplica("it-restart", "trap 'exit 4' TERM; while true; do sleep 1; done"))
	within(t, time.Minute, "it runs", func() bool { return phaseOf(r, "it-restart") == v1.PhaseRunning })
	before := pidOf(t, "it-restart")
	if err := restartContainerd(); err != nil {
		t.Fatal(err)
	}
	// For longer than the backoff a false exit would restart it after.
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); <-ticker.C {
		if after, status := pidOf(t, "it-restart"), statusOf(r, "it-restart"); after != before ||
			status.Restarts != 0 || status.Phase != v1.PhaseRunning {
			t.Fatalf("the container was restarted: pid %d then %d, %+v", before, after, status)
		}
	}
	// An exit after the restart is still seen.
	if err := integrationRuntime.Signal(context.Background(), "it-restart", syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	within(t, 30*time.Second, "the exit after the restart", func() bool {
		exit := statusOf(r, "it-restart").LastExit
		return exit != nil && exit.Code == 4
	})
	apply(t, r, "2")
}

func pidOf(t *testing.T, id string) int {
	t.Helper()
	containers, err := integrationRuntime.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	for _, container := range containers {
		if container.ID == id {
			return container.PID
		}
	}
	t.Fatalf("%s has no container", id)
	return 0
}

func TestChecksReachTheContainersNetworkAndNameItsPorts(t *testing.T) {
	r := realReconciler(t, Store{Directory: t.TempDir()})
	runReconciler(t, r)
	replica := shellReplica("it-web", "mkdir -p /tmp/w && echo ok > /tmp/w/index.html && exec httpd -f -p 8080 -h /tmp/w")
	replica.Spec.Startup = &v1.Probe{HTTP: &v1.HTTPProbe{Port: 8080, Path: "/"}, PeriodSeconds: 1, TimeoutSeconds: 1,
		FailureThreshold: 30, SuccessThreshold: 1}
	replica.Spec.Readiness = &v1.Probe{TCP: &v1.TCPProbe{Port: 9090}, PeriodSeconds: 1, TimeoutSeconds: 1,
		FailureThreshold: 1, SuccessThreshold: 1}
	apply(t, r, "1", replica)
	within(t, time.Minute, "the startup check passes and readiness names the port", func() bool {
		status := statusOf(r, "it-web")
		return status.Phase == v1.PhaseRunning && status.Message != nil &&
			strings.Contains(*status.Message, "nothing answers on port 9090") &&
			strings.HasSuffix(*status.Message, "the container listens on 8080")
	})
	if ports := statusOf(r, "it-web").Ports; len(ports) != 1 || ports[0] != 8080 {
		t.Fatalf("ports %v", ports)
	}
	apply(t, r, "2")
}
