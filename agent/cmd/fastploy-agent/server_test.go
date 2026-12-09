package main

import (
	"os"
	"testing"
)

func TestServerModesAreNamedByAllTheirWords(t *testing.T) {
	for _, args := range [][]string{{"run"}, {"boot", "firewall"}, {"boot", "nftables"}, {"firewall", "install"},
		{"firewall", "uninstall"}, {"--fence"}, {"boot", "volumes"}, {"boot", "mesh"}, {"--apply-security"},
		{"--security-report"}, {"--remove-ssh-key"}} {
		if _, ok := serverMode(args); !ok {
			t.Errorf("%q is not a mode", args)
		}
	}
	for _, args := range [][]string{{"volumes", "grow"}, {"volumes", "grow", "--size", "53687091200"}} {
		if _, ok := serverMode(args); !ok {
			t.Errorf("%q is not a mode", args)
		}
	}
	for _, args := range [][]string{{"install", "--builds"}, {"repair"}, {"uninstall", "--erase-data"}, {"preflight"}} {
		if _, ok := serverMode(args); !ok {
			t.Errorf("%q is not a mode", args)
		}
	}
	for _, args := range [][]string{{}, {"boot"}, {"firewall"}, {"run", "now"}, {"boot", "firewall", "--now"},
		{"boot firewall"}, {"boot", "volumes", "--now"}, {"boot volumes"}, {"mesh"}, {"boot", "mesh", "--now"},
		{"boot mesh"}, {"--volumes"}, {"run", "volumes"}, {"--install"}, {"run", "install"}} {
		if _, ok := serverMode(args); ok {
			t.Errorf("%q is taken for a mode", args)
		}
	}
}

// install.sh passes the setup code in the environment, never on the command line ps shows, and the
// Agent keeps it from every program it starts.
func TestTheSetupCodeComesFromTheEnvironmentAndLeavesIt(t *testing.T) {
	t.Setenv(setupCodeVariable, "FP-ABCD-EFGH-JKLM-NPQR")
	if got := setupCode(); got != "FP-ABCD-EFGH-JKLM-NPQR" {
		t.Fatalf("setup code %q", got)
	}
	if _, ok := os.LookupEnv(setupCodeVariable); ok {
		t.Fatal("the setup code stayed in the environment")
	}
}

// Without root the preflight cannot read ports, load modules or build loop devices, so it would report a Server it
// cannot see, and growth cannot attach loop devices or grow the filesystem: every subcommand that changes
// the Server refuses to run as another user.
func TestTheInstallerAndVolumesGrowRunOnlyAsRoot(t *testing.T) {
	if err := requireRoot(1000); err == nil || err.Error() != "run this as root" {
		t.Fatalf("error %v", err)
	}
	if err := requireRoot(0); err != nil {
		t.Fatal(err)
	}
}
