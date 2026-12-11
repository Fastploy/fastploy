package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"

	"github.com/containerd/containerd/v2/core/runtime/v2/logging"

	"github.com/fastploy/fastploy/agent/internal/agentrun"
	"github.com/fastploy/fastploy/agent/internal/firewall"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/install"
	"github.com/fastploy/fastploy/agent/internal/mesh"
	"github.com/fastploy/fastploy/agent/internal/runtime"
	"github.com/fastploy/fastploy/agent/internal/securitywork"
	"github.com/fastploy/fastploy/agent/internal/volumes"
)

// serverModes are the subcommands of the Agent on an enrolled Server, by their words.
var serverModes = map[string]func(){
	"run": runServerAgent,
	// fastploy-firewall.service, before the network and Fastploy's containerd.
	"boot firewall": func() { onHost("firewall not loaded", firewall.Boot) },
	// nftables.service's start and reload, which load the system's configuration with Fastploy's table.
	"boot nftables": func() { onHost("nftables not loaded", firewall.LoadSystem) },
	// fastploy-containerd.service, which starts no container before the firewall's rules are live.
	"firewall check": func() {
		onHost("the Apps wait for the firewall", func(ctx context.Context, host hostpolicy.Host) error {
			_, err := firewall.Check(ctx, host)
			return err
		})
	},
	"firewall install":   func() { onHost("firewall not installed", firewall.Install) },
	"firewall uninstall": func() { onHost("firewall not uninstalled", firewall.Uninstall) },
	firewall.FenceMode:   func() { onHost("firewall not fenced", firewall.Fence) },
	firewall.NetworkMode: func() {
		onHost("the firewall's container network not set", func(ctx context.Context, host hostpolicy.Host) error {
			return firewall.SetNetworkFrom(ctx, host, os.Stdin)
		})
	},
	// fastploy-volumes.service: attaches and mounts the volume filesystem at boot.
	"boot volumes": func() {
		if err := volumes.System().Boot(context.Background()); err != nil {
			fatal("volume filesystem not mounted", err)
		}
	},
	// fastploy-mesh.service, before the Server's containers start: wg0 from the document on disk.
	"boot mesh": bootMesh,
	"--security-report": func() {
		if err := securitywork.WriteSecurityReport(context.Background(), os.Stdout); err != nil {
			fatal("security report failed", err)
		}
	},
	"--apply-security": func() {
		if err := securitywork.ApplySecurity(context.Background(), os.Stdin, os.Stdout, firewall.ApplySecurity); err != nil {
			fatal("security state not applied", err)
		}
	},
	"--remove-ssh-key": func() {
		if err := securitywork.RemoveSSHKey(context.Background(), os.Stdin, os.Stdout); err != nil {
			fatal("SSH key not removed", err)
		}
	},
}

// flagModes take flags after their one word: the installer's subcommands (installer.go), `volumes grow` and the
// containers' logger.
var flagModes = map[string]func(args []string){
	"logger":    runLogger,
	"install":   runInstall,
	"repair":    runRepair,
	"uninstall": runUninstall,
	"preflight": runPreflight,
	"volumes":   runVolumes,
}

func serverMode(args []string) (func(), bool) {
	if len(args) > 0 {
		if mode, ok := flagModes[args[0]]; ok {
			return func() { mode(args[1:]) }, true
		}
	}
	if slices.ContainsFunc(args, func(arg string) bool { return strings.Contains(arg, " ") }) {
		return nil, false
	}
	mode, ok := serverModes[strings.Join(args, " ")]
	return mode, ok
}

// runVolumes is `volumes grow`, which the volumes.grow work runs outside the Agent's sandbox: a loop file grows to
// --size, a named device's filesystem to the device's size.
func runVolumes(args []string) {
	if len(args) == 0 || args[0] != "grow" {
		exit(errors.New("usage: fastploy-agent volumes grow [--size BYTES]"))
	}
	flags := flag.NewFlagSet("volumes grow", flag.ContinueOnError)
	size := flags.Int64("size", 0, "the loop file's new size in bytes, a whole number of GiB")
	if err := flags.Parse(args[1:]); err != nil {
		os.Exit(2)
	}
	if flags.NArg() > 0 {
		exit(fmt.Errorf("unexpected argument %q", flags.Arg(0)))
	}
	if err := requireRoot(os.Geteuid()); err != nil {
		exit(err)
	}
	var sizeBytes *int64
	flags.Visit(func(set *flag.Flag) {
		if set.Name == "size" {
			sizeBytes = size
		}
	})
	detail, err := volumes.System().Grow(context.Background(), sizeBytes)
	if err != nil {
		exit(err)
	}
	fmt.Println(detail)
}

// requireRoot refuses to change the Server as another user: the installer's steps and volume growth change the system,
// and the preflight could not see the ports, modules and devices it checks.
func requireRoot(euid int) error {
	if euid != 0 {
		return errors.New("run this as root")
	}
	return nil
}

func exit(err error) {
	fmt.Fprintln(os.Stderr, "fastploy-agent:", err)
	os.Exit(1)
}

func onHost(failure string, step func(context.Context, hostpolicy.Host) error) {
	if err := step(context.Background(), hostpolicy.SystemHost()); err != nil {
		fatal(failure, err)
	}
}

// superviseUpdate is `fastploy-agent supervise-update <version>`, run by fastploy-agent-update@<version>.service from
// the previous binary: it swaps the new Agent in and restores this one unless the new one confirms within 90 seconds.
func superviseUpdate(version string) {
	if err := agentrun.Supervise(context.Background(), version); err != nil {
		fatal("Agent update not supervised", err)
	}
}

// bootMesh brings wg0 up from the mesh document on disk, with the control plane unreachable.
func bootMesh() {
	wg0, closeMesh, err := mesh.Open(false)
	if err != nil {
		fatal("wg0 not brought up", err)
	}
	defer func() { _ = closeMesh() }()
	if err := wg0.Boot(context.Background()); err != nil {
		fatal("wg0 not brought up", err)
	}
}

func runServerAgent() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	err := agentrun.Run(ctx, agentrun.Config{
		IdentityDirectory: envOr("FASTPLOY_IDENTITY_DIR", "/var/lib/fastploy/identity"),
		JournalDirectory:  envOr("FASTPLOY_JOURNAL_DIR", "/var/lib/fastploy/agent/journal"),
		// Only a development control plane on a loopback address needs it: signed requests are bound to
		// agents.<platform domain>.
		SignedHost:  os.Getenv("FASTPLOY_AGENTS_HOST"),
		Version:     version,
		Commit:      commit,
		SessionFile: install.SessionFile,
	})
	if err != nil {
		fatal("Agent stopped", err)
	}
}

// runLogger is `logger <directory>`, which Fastploy's containerd's shim starts for each run of a container with its
// stdout and stderr (binary logging): it writes the container's log until both end, also while the Agent restarts.
func runLogger(args []string) {
	if len(args) != 1 {
		fatal("the logger takes its log directory", errors.New("usage: fastploy-agent logger <directory>"))
	}
	logging.Run(func(_ context.Context, config *logging.Config, ready func() error) error {
		return runtime.RunLogger(args[0], config.ID, config.Stdout, config.Stderr, ready)
	})
}
