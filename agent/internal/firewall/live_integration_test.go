//go:build integration && linux

package firewall

import (
	"context"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
)

// testbedHost is the test bed's Server as the Agent sees it: its files under root, its commands in its network
// namespace.
type testbedHost struct {
	hostpolicy.Host
	root, namespace string
}

func (b *testbed) host() testbedHost {
	return testbedHost{Host: hostpolicy.SystemHost(), root: b.t.TempDir(), namespace: b.ns("srv")}
}

func (h testbedHost) path(path string) string { return filepath.Join(h.root, path) }

func (h testbedHost) ReadFile(path string) ([]byte, error)  { return os.ReadFile(h.path(path)) }
func (h testbedHost) Stat(path string) (fs.FileInfo, error) { return os.Stat(h.path(path)) }
func (h testbedHost) Remove(path string) error              { return h.Host.Remove(h.path(path)) }
func (h testbedHost) WriteFile(path string, content []byte, mode os.FileMode) error {
	return h.Host.WriteFile(h.path(path), content, mode)
}

func (h testbedHost) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	inside := []string{"netns", "exec", h.namespace, name}
	for _, arg := range args {
		if strings.HasPrefix(arg, "/etc/") {
			arg = h.path(arg)
		}
		inside = append(inside, arg)
	}
	return h.Host.Run(ctx, "ip", inside...)
}

// The live rules read as loaded whatever traffic they count and whoever the probe's sets hold, in every profile.
func TestIntegrationTheLiveRulesReadAsLoadedWhateverTheyCount(t *testing.T) {
	bed, ctx := newTestbed(t), t.Context()
	bed.listen(listening...)
	host := bed.host()
	off := *standard()
	off.Lockdown = hostpolicy.LockdownOff
	network := Network{ContainerSubnet: "10.42.0.0/23"}
	for name, apply := range map[string]func() error{
		"standard": func() error { return ApplySecurity(ctx, host, *standard()) },
		"off":      func() error { return ApplySecurity(ctx, host, off) },
		"network":  func() error { return SetNetwork(ctx, host, network) },
		"fenced":   func() error { return Fence(ctx, host) },
	} {
		if err := apply(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		bed.reaches("pub", serverPublic, 8080)
		bed.inside("pub", func() {
			probe, err := net.Dial("udp4", serverPublic+":51820")
			if err != nil {
				t.Fatal(err)
			}
			defer probe.Close()
			if _, err := probe.Write([]byte("FPPROBE1" + strings.Repeat("n", 16))); err != nil {
				t.Fatal(err)
			}
		})
		if _, err := Check(ctx, host); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
}

// A flush or a rule someone deleted opens the Server's private ports: the Agent sees it and closes them again, and
// leaves the other owners' tables alone.
func TestIntegrationTheAgentPutsFlushedOrChangedRulesBack(t *testing.T) {
	bed, ctx := newTestbed(t), t.Context()
	bed.listen(listening...)
	host := bed.host()
	if err := ApplySecurity(ctx, host, *standard()); err != nil {
		t.Fatal(err)
	}
	keeper := &Keeper{Host: host, Report: func() { t.Error("reported a firewall the Agent repaired") }}
	protected := map[int]bool{80: true, 8080: false, 30501: false}
	bed.expect("pub", serverPublic, protected)
	for name, change := range map[string][]string{
		"flushed":         {"flush", "ruleset"},
		"a chain emptied": {"flush", "chain", "inet", "fastploy", "inbound"},
	} {
		bed.run("ip", append([]string{"netns", "exec", bed.ns("srv"), "nft"}, change...)...)
		bed.run("ip", "netns", "exec", bed.ns("srv"), "nft", "add", "table", "inet", "unrelated")
		if !bed.reaches("pub", serverPublic, 8080) {
			t.Fatalf("%s: the Server's private port is still closed, so this proves nothing", name)
		}
		if _, err := Check(ctx, host); err == nil {
			t.Fatalf("%s: the rules count as loaded", name)
		}
		keeper.keep(ctx)
		if lockdown, err := Check(ctx, host); err != nil || lockdown != hostpolicy.LockdownStandard {
			t.Fatalf("%s: after the repair: %q, %v", name, lockdown, err)
		}
		bed.expect("pub", serverPublic, protected)
		bed.run("ip", "netns", "exec", bed.ns("srv"), "nft", "list", "table", "inet", "unrelated")
	}
}
