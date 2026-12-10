package firewall

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

const loadTheTable = "/usr/sbin/nft -f "

// protected is a Server whose firewall is installed and holds the lockdown Fastploy sent.
func protected(t *testing.T) *fakeHost {
	t.Helper()
	host := installed(t)
	if err := ApplySecurity(ctx, host, *standard()); err != nil {
		t.Fatal(err)
	}
	host.ran = nil
	return host
}

// A Server is protected only once the lockdown's rules are in the kernel, whatever its files say.
func TestCheckReadsTheRulesThatAreLoaded(t *testing.T) {
	if lockdown, err := Check(ctx, protected(t)); err != nil || lockdown != hostpolicy.LockdownStandard {
		t.Fatalf("a protected Server: %q, %v", lockdown, err)
	}
	if _, err := Check(ctx, ubuntu()); err == nil || !strings.Contains(err.Error(), "not installed") {
		t.Fatalf("a Server without a firewall: %v", err)
	}
	// The probe's sets fill as datagrams come, which nft shows in a comment.
	probed := protected(t)
	probed.live = strings.Replace(probed.live, "\n", "\t# count 12\n", 1)
	if _, err := Check(ctx, probed); err != nil {
		t.Fatalf("a set that filled up counts as a change: %v", err)
	}
	// The table came with the install, and no lockdown yet.
	if lockdown, err := Check(ctx, installed(t)); err != nil || lockdown != "" {
		t.Fatalf("a Server without a lockdown: %q, %v", lockdown, err)
	}
	off := *standard()
	off.Lockdown = hostpolicy.LockdownOff
	host := installed(t)
	if err := ApplySecurity(ctx, host, off); err != nil {
		t.Fatal(err)
	}
	if lockdown, err := Check(ctx, host); err != nil || lockdown != hostpolicy.LockdownOff {
		t.Fatalf("a lockdown that is off: %q, %v", lockdown, err)
	}
	for name, change := range map[string]func(*fakeHost){
		"flushed":         func(h *fakeHost) { h.live = "" },
		"changed by hand": func(h *fakeHost) { h.live += "# someone's rule\n" },
		"never compared":  func(h *fakeHost) { delete(h.files, liveFile) },
	} {
		t.Run(name, func(t *testing.T) {
			host := protected(t)
			change(host)
			if _, err := Check(ctx, host); err == nil {
				t.Fatal("rules that are not the loaded ones count as protection")
			}
			if len(host.unlocked) > 0 {
				t.Fatalf("read the state without the lock: %v", host.unlocked)
			}
		})
	}
}

// A reboot, `nft flush ruleset` or a change by hand: the rules come back, and nothing is loaded while they are there.
func TestTheKeeperPutsMissingOrChangedRulesBack(t *testing.T) {
	host := protected(t)
	live := host.live
	reports := 0
	keeper := &Keeper{Host: host, Report: func() { reports++ }}
	keeper.keep(ctx)
	if slices.Contains(host.ran, loadTheTable+candidateFile) {
		t.Fatal("loaded a table that was there")
	}
	for name, change := range map[string]func(){
		"flushed":        func() { host.live = "" },
		"changed":        func() { host.live = "table inet fastploy {}\n" },
		"never compared": func() { delete(host.files, liveFile) },
	} {
		change()
		keeper.keep(ctx)
		if host.live != live {
			t.Fatalf("%s: live is\n%s", name, host.live)
		}
	}
	if reports != 0 {
		t.Fatalf("%d reports for a firewall the Agent repaired", reports)
	}
}

// The control plane hears at once of a firewall that stays broken, once, and again when it works.
func TestTheKeeperReportsAFirewallItCannotRepair(t *testing.T) {
	host := protected(t)
	live := host.live
	reports := 0
	keeper := &Keeper{Host: host, Report: func() { reports++ }}
	host.live = ""
	host.failing[loadTheTable+candidateFile] = true
	keeper.keep(ctx)
	keeper.keep(ctx)
	if reports != 1 {
		t.Fatalf("%d reports of a broken firewall", reports)
	}
	if host.state(t).Security == nil {
		t.Fatal("a failed repair lost the lockdown")
	}
	host.failing = map[string]bool{}
	keeper.keep(ctx)
	if reports != 2 || host.live != live {
		t.Fatalf("%d reports after the repair, live:\n%s", reports, host.live)
	}
}

func TestTheKeeperLeavesAServerWithoutTheFirewallAlone(t *testing.T) {
	host := ubuntu()
	(&Keeper{Host: host, Report: func() { t.Error("reported") }}).keep(ctx)
	if len(host.ran) > 0 || len(host.files) != 2 {
		t.Fatalf("ran %q, files %v", host.ran, sortedKeys(host.files))
	}
}

func TestTheKeeperLooksUntilItIsStopped(t *testing.T) {
	host := protected(t)
	ctx, cancel := context.WithCancel(ctx)
	host.live = ""
	host.failing[loadTheTable+candidateFile] = true
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		(&Keeper{Host: host, Report: cancel}).Run(ctx, time.Millisecond)
	}()
	select {
	case <-ended:
	case <-time.After(10 * time.Second):
		t.Fatal("did not look, or did not stop")
	}
}
