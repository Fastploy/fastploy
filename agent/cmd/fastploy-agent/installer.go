package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/install"
	"github.com/fastploy/fastploy/agent/internal/preflight"
)

// The installer's subcommands:
//
//	fastploy-agent install --agents-url URL [--volume-device /dev/disk/by-id/ID [--wipe-volume-device]] [--builds]
//	fastploy-agent repair
//	fastploy-agent uninstall [--erase-data] [--keep-agent | --finalize <work ID>]
//	fastploy-agent preflight [--volume-device /dev/disk/by-id/ID [--wipe-volume-device]] [--builds]
//
// install.sh runs install with the agents URL it was served from, the setup code in FASTPLOY_SETUP_CODE, and the
// rest of the command a person copied. The code is never a flag: a command line is what ps shows every user.

func runInstall(args []string) {
	flags := flag.NewFlagSet("install", flag.ContinueOnError)
	var config install.Config
	flags.StringVar(&config.AgentsURL, "agents-url", "", "https://agents.<platform domain>")
	preflightFlags(flags, &config.Options)
	parse(flags, args)
	config.SetupCode = setupCode()
	config.SignedHost = os.Getenv("FASTPLOY_AGENTS_HOST")
	if config.AgentsURL == "" {
		exit(errors.New("--agents-url is required; install with the command from Add Server"))
	}
	runAsRoot(install.RunInstall, config)
}

// setupCodeVariable is how install.sh hands the setup code over, so it never shows on a command line.
const setupCodeVariable = "FASTPLOY_SETUP_CODE"

// setupCode is the code given by hand, or else the one install.sh put in the environment, which it then leaves so
// no program the Agent starts inherits it.
func setupCode() string {
	code := os.Getenv(setupCodeVariable)
	_ = os.Unsetenv(setupCodeVariable)
	return code
}

func runRepair(args []string) {
	parse(flag.NewFlagSet("repair", flag.ContinueOnError), args)
	runAsRoot(install.RunRepair, install.Config{SignedHost: os.Getenv("FASTPLOY_AGENTS_HOST")})
}

func runUninstall(args []string) {
	flags := flag.NewFlagSet("uninstall", flag.ContinueOnError)
	var config install.Config
	flags.BoolVar(&config.EraseData, "erase-data", false, "erase the volume filesystem too")
	flags.BoolVar(&config.KeepAgent, "keep-agent", false, "keep the Agent, its identity and its session")
	flags.StringVar(&config.FinalizeWork, "finalize", "", "the FINALIZE work item whose delivered result to wait for")
	parse(flags, args)
	runAsRoot(install.RunUninstall, config)
}

// runPreflight prints the preflight's report as JSON, and exits 1 when it refuses.
func runPreflight(args []string) {
	flags := flag.NewFlagSet("preflight", flag.ContinueOnError)
	var options preflight.Options
	preflightFlags(flags, &options)
	parse(flags, args)
	if err := requireRoot(os.Geteuid()); err != nil {
		exit(err)
	}
	_, err := identity.LoadServer(install.SystemPaths().Identity)
	options.Installed = err == nil
	report, err := preflight.Run(context.Background(), preflight.SystemHost(), options)
	if err != nil {
		exit(err)
	}
	if err := writeReport(os.Stdout, report); err != nil {
		exit(err)
	}
	if !report.Passed {
		os.Exit(1)
	}
}

func writeReport(out io.Writer, report preflight.Report) error {
	encoder := json.NewEncoder(out)
	encoder.SetIndent("", "  ")
	encoder.SetEscapeHTML(false)
	return encoder.Encode(report)
}

func preflightFlags(flags *flag.FlagSet, options *preflight.Options) {
	flags.StringVar(&options.VolumeDevice, "volume-device", "", "a /dev/disk/by-id/ device for volumes, instead of a loop file")
	flags.BoolVar(&options.WipeVolumeDevice, "wipe-volume-device", false, "erase what the volume device holds")
	flags.BoolVar(&options.Builds, "builds", false, "the Server has the Builds role")
}

func parse(flags *flag.FlagSet, args []string) {
	if err := flags.Parse(args); err != nil {
		os.Exit(2)
	}
	if flags.NArg() > 0 {
		exit(fmt.Errorf("unexpected argument %q", flags.Arg(0)))
	}
}

func runAsRoot(run func(context.Context, install.Config) error, choices install.Config) {
	if err := requireRoot(os.Geteuid()); err != nil {
		exit(err)
	}
	config, err := install.SystemConfig(choices)
	if err != nil {
		exit(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, config); err != nil {
		stop()
		exit(err)
	}
}
