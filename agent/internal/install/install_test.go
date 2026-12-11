package install

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/bundle"
	"github.com/fastploy/fastploy/agent/internal/facts"
	"github.com/fastploy/fastploy/agent/internal/hostpolicy"
	"github.com/fastploy/fastploy/agent/internal/identity"
	"github.com/fastploy/fastploy/agent/internal/mesh"
	"github.com/fastploy/fastploy/agent/internal/netstack"
	"github.com/fastploy/fastploy/agent/internal/preflight"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/update"
	"github.com/fastploy/fastploy/agent/internal/volumes"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	testServerID  = "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12"
	testComputeID = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d"
	testCode      = "FP-ABCD-EFGH-JKLM-NPQR"
)

// fakeServer is a Server as install sees it through hostpolicy.Host: its files, its packages, its units and its live
// kernel settings. Starting fastploy-agent.service opens a session at once unless noSession says it never does.
type fakeServer struct {
	mutex     sync.Mutex
	files     map[string]string
	installed map[string]bool
	enabled   map[string]bool
	ran       []string
	failing   map[string]bool
	// failOnce fails a command once with this message, as dpkg does while another process holds its lock.
	failOnce  map[string]string
	noSession bool
	paths     Paths
	firewall  bool
	// lockdown is the one the live rules hold. The Agent applies the control plane's as its session opens, which fails
	// without nftables, as on a Server whose image leaves it out; noLockdown says it never does.
	lockdown   string
	noLockdown bool
	// flushed says the rules are gone, and firewall.Install does not bring them back.
	flushed bool
	// mainPID is the running Agent's process, whose /proc/<pid>/exe is the binary it started from; 0 when stopped.
	mainPID int
	// wg0 exists once fastploy-mesh.service ran `boot mesh`.
	wg0 bool
}

func newFakeServer(paths Paths) *fakeServer {
	return &fakeServer{
		files: map[string]string{
			"/proc/sys/fs/inotify/max_user_instances": "128\n",
			"/proc/sys/fs/inotify/max_user_watches":   "65536\n",
			"/proc/sys/net/ipv4/ip_forward":           "0\n",
		},
		installed: map[string]bool{"ca-certificates": true},
		enabled:   map[string]bool{},
		failing:   map[string]bool{},
		failOnce:  map[string]string{},
		paths:     paths,
	}
}

type fileInfo struct{ fs.FileInfo }

func (h *fakeServer) ReadFile(path string) ([]byte, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	content, ok := h.files[path]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return []byte(content), nil
}

func (h *fakeServer) Stat(path string) (fs.FileInfo, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if _, ok := h.files[path]; !ok {
		return nil, fs.ErrNotExist
	}
	return fileInfo{}, nil
}

// Glob matches the pattern against every file and every directory that holds one.
func (h *fakeServer) Glob(pattern string) ([]string, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	var matches []string
	for path := range h.files {
		for ; path != "/" && path != "."; path = filepath.Dir(path) {
			if ok, err := filepath.Match(pattern, path); err != nil {
				return nil, err
			} else if ok && !slices.Contains(matches, path) {
				matches = append(matches, path)
			}
		}
	}
	slices.Sort(matches)
	return matches, nil
}

func (h *fakeServer) DiskUsedPercent(string) (int, error) { return 0, nil }

func (h *fakeServer) WriteFile(path string, content []byte, _ os.FileMode) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.ran = append(h.ran, "write "+path)
	h.files[path] = string(content)
	return nil
}

func (h *fakeServer) Remove(path string) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	delete(h.files, path)
	return nil
}

// readOnly are the commands that look without changing anything.
var readOnly = []string{"dpkg-query", "systemctl is-enabled", "systemctl is-active", "systemctl show", "ip link show",
	"journalctl"}

func (h *fakeServer) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	command := strings.Join(append([]string{name}, args...), " ")
	if !slices.ContainsFunc(readOnly, func(prefix string) bool { return strings.HasPrefix(command, prefix) }) {
		h.ran = append(h.ran, command)
	}
	if h.failing[command] {
		return []byte("failed"), errors.New("exit status 1")
	}
	if message, ok := h.failOnce[command]; ok {
		delete(h.failOnce, command)
		return nil, errors.New(name + ": exit status 2: " + message)
	}
	switch {
	case name == "dpkg-query":
		if h.installed[args[len(args)-1]] {
			return []byte("install ok installed"), nil
		}
		return nil, errors.New("not installed")
	case name == "env" && slices.Contains(args, "install"):
		for _, name := range args[slices.Index(args, "--no-install-recommends")+1:] {
			h.installed[name] = true
		}
	case name == "sysctl":
		for line := range strings.SplitSeq(h.files[args[len(args)-1]], "\n") {
			key, value, ok := strings.Cut(line, " = ")
			if ok && !strings.HasPrefix(key, "#") {
				h.files["/proc/sys/"+strings.ReplaceAll(key, ".", "/")] = value + "\n"
			}
		}
	case name == "systemctl" && len(args) == 2 && args[0] == "is-enabled":
		if h.enabled[args[1]] {
			return []byte("enabled\n"), nil
		}
		return []byte("disabled\n"), errors.New("exit status 1")
	case name == "systemctl" && len(args) == 2 && args[0] == "enable":
		h.enabled[args[1]] = true
	case name == "systemctl" && len(args) == 2 && args[0] == "disable":
		delete(h.enabled, args[1])
	case command == "systemctl show --property MainPID --value "+agentUnit:
		return []byte(fmt.Sprintf("%d\n", h.mainPID)), nil
	case command == "systemctl enable --now "+agentUnit && h.mainPID != 0:
		h.enabled[agentUnit] = true
	case command == "systemctl enable --now "+agentUnit, command == "systemctl restart "+agentUnit:
		h.enabled[agentUnit] = h.enabled[agentUnit] || strings.Contains(command, "enable")
		delete(h.files, fmt.Sprintf("/proc/%d/exe", h.mainPID))
		h.mainPID += 100
		h.files[fmt.Sprintf("/proc/%d/exe", h.mainPID)] = h.files[h.paths.Binary]
		delete(h.files, h.paths.SessionFile)
		if !h.noSession {
			h.files[h.paths.SessionFile] = "session\n"
			if h.installed["nftables"] && !h.noLockdown && h.lockdown == "" {
				h.lockdown = hostpolicy.LockdownStandard
			}
		}
	case command == "systemctl disable --now "+agentUnit:
		delete(h.enabled, agentUnit)
		delete(h.files, fmt.Sprintf("/proc/%d/exe", h.mainPID))
		h.mainPID = 0
		delete(h.files, h.paths.SessionFile)
	case command == "systemctl is-active "+meshUnit && !h.enabled[meshUnit]:
		return nil, errors.New("exit status 3")
	case command == "systemctl restart "+meshUnit:
		h.wg0 = true
	case command == "systemctl disable --now "+meshUnit:
		delete(h.enabled, meshUnit)
	case command == "ip link show dev wg0" && !h.wg0:
		return nil, errors.New(`Device "wg0" does not exist.`)
	case name == "rm":
		for path := range h.files {
			if target := args[len(args)-1]; path == target || strings.HasPrefix(path, target+"/") {
				delete(h.files, path)
			}
		}
	case name == "journalctl":
		return []byte("the session was refused\n"), nil
	}
	return nil, nil
}

// fakeLink is wg0's link, which the mesh's own tests create in network namespaces.
type fakeLink struct{ *fakeServer }

func (fakeLink) Ensure(context.Context, string, netip.Prefix, int) error { return nil }
func (fakeLink) Routes(context.Context, string, []netip.Prefix) error    { return nil }
func (l fakeLink) Remove(context.Context, string) error {
	h := l.fakeServer
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.ran = append(h.ran, "delete wg0")
	h.wg0 = false
	return nil
}

// state is what install changed: the files and the enabled units.
func (h *fakeServer) state() (map[string]string, map[string]bool) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	return maps.Clone(h.files), maps.Clone(h.enabled)
}

func (h *fakeServer) mutations() []string {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	return slices.Clone(h.ran)
}

// applyLockdown is the running Agent applying the control plane's lockdown.
func (h *fakeServer) applyLockdown(lockdown string) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.lockdown = lockdown
}

// checkFirewall is package firewall's Check on the fake Server.
func (h *fakeServer) checkFirewall(context.Context, hostpolicy.Host) (string, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if !h.firewall || h.flushed {
		return "", errors.New("the firewall's rules are not loaded")
	}
	return h.lockdown, nil
}

// fakeFirewall is the firewall step, the Agent's nftables table, which its own tests prove.
func (h *fakeServer) fakeFirewall() Firewall {
	return Firewall{
		Installed: func(ctx context.Context, host hostpolicy.Host) (bool, error) {
			lockdown, err := h.checkFirewall(ctx, host)
			return err == nil && lockdown != "", nil
		},
		Install: func(context.Context, hostpolicy.Host) error {
			h.firewall = true
			return h.WriteFile("/etc/fastploy/firewall.nft", []byte("table inet fastploy {}\n"), 0o600)
		},
		Check: h.checkFirewall,
		Uninstall: func(context.Context, hostpolicy.Host) error {
			h.firewall = false
			h.applyLockdown("")
			return h.Remove("/etc/fastploy/firewall.nft")
		},
	}
}

// fakeProxy is step 10, fastploy-proxy's unit, which package proxy's own tests prove.
// testSubnet is the container subnet the fake control plane's mesh document gives.
var testSubnet = "10.42.4.0/23"

// fakeNetwork is step 9 on the fake Server: fp0's addresses kept as a file, the subnet read from the mesh document.
func (h *fakeServer) fakeNetwork(paths mesh.Paths) Network {
	const fp0 = "/sys/class/net/fp0/fastploy-addresses"
	return Network{
		Subnet: func() (netip.Prefix, error) { return netstack.SubnetOf(paths) },
		Installed: func(subnet netip.Prefix) (bool, error) {
			content, err := h.ReadFile(fp0)
			return err == nil && string(content) == subnet.String(), nil
		},
		Ensure: func(subnet netip.Prefix) error { return h.WriteFile(fp0, []byte(subnet.String()), 0o644) },
		Remove: func() error { return h.Remove(fp0) },
		Docker: func(context.Context) {},
	}
}

func (h *fakeServer) fakeProxy() Proxy {
	const unit = "/etc/systemd/system/fastploy-proxy.service"
	return Proxy{
		Installed: func(context.Context, hostpolicy.Host) (bool, error) {
			_, err := h.ReadFile(unit)
			return err == nil, nil
		},
		Install: func(context.Context, hostpolicy.Host) error {
			return h.WriteFile(unit, []byte("[Unit]\nDescription=Fastploy proxy\n"), 0o644)
		},
		Uninstall: func(context.Context, hostpolicy.Host) error { return h.Remove(unit) },
	}
}

// fakeRuntime is step 8, Fastploy's containerd, which package runtime's own tests prove: it keeps the source its
// programs came from.
func (h *fakeServer) fakeRuntime(store bundle.Store) Runtime {
	const config = "/etc/fastploy/containerd/config.toml"
	return Runtime{
		Installed: func(_ context.Context, _ hostpolicy.Host, source string) (bool, error) {
			current, err := h.ReadFile(config)
			return err == nil && string(current) == source, nil
		},
		Install: func(_ context.Context, _ hostpolicy.Host, source string) error {
			return h.WriteFile(config, []byte(source), 0o644)
		},
		Uninstall: func(context.Context, hostpolicy.Host) error {
			h.mutex.Lock()
			h.ran = append(h.ran, "runtime uninstall")
			h.mutex.Unlock()
			return h.Remove(config)
		},
		Bundle: store, Architecture: "amd64", BundleTimeout: 200 * time.Millisecond,
	}
}

var issued = time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)

// keepBundle keeps a Server bundle issued at issuedAt in store, as bundle.apply does, with its runtime's programs
// for amd64.
func keepBundle(store bundle.Store, issuedAt time.Time) error {
	binary := func(data string) bundle.Binary {
		sum := sha256.Sum256([]byte(data))
		return bundle.Binary{SHA256: hex.EncodeToString(sum[:]), Size: int64(len(data))}
	}
	component := func(name, version string) bundle.Component {
		return bundle.Component{Version: version, Binaries: map[string]bundle.Binary{
			"amd64": binary(name + " amd64"), "arm64": binary(name + " arm64")}}
	}
	kept := bundle.Bundle{Schema: bundle.Schema, Version: "0.8.0", IssuedAt: issuedAt,
		ExpiresAt: issuedAt.Add(bundle.Validity), Agent: component("fastploy-agent", "0.8.0"),
		Runtime: bundle.Runtime{Containerd: component("containerd", "v2.4.3"),
			Shim: component("containerd-shim-runc-v2", "v2.4.3"), Runc: component("runc", "v1.6.0"),
			Proxy: bundle.Component{Version: "0.8.0", Binaries: map[string]bundle.Binary{}},
			Init:  bundle.Component{Version: "0.8.0", Binaries: map[string]bundle.Binary{}}}}
	raw, err := json.Marshal(kept)
	if err != nil {
		return err
	}
	programs := map[string][]byte{}
	for _, name := range []string{"containerd", "containerd-shim-runc-v2", "runc"} {
		programs[name] = []byte(name + " amd64")
	}
	return store.Install(kept, raw, programs)
}

// fakeVolumes is step 6, the volume filesystem, which package volumes' own tests prove: it keeps the choice it was
// made with, and the erase uninstall was asked for.
func (h *fakeServer) fakeVolumes() Volumes {
	const state = "/etc/fastploy/volumes.json"
	content := func(choice volumes.Choice) string {
		return fmt.Sprintf("device=%s builds=%t wipe=%t\n", choice.Device, choice.Builds, choice.WipeDevice)
	}
	return Volumes{
		Installed: func(_ context.Context, choice volumes.Choice) (bool, error) {
			current, err := h.ReadFile(state)
			return err == nil && string(current) == content(choice), nil
		},
		Install: func(_ context.Context, choice volumes.Choice) (string, error) {
			return "The volume filesystem is made.", h.WriteFile(state, []byte(content(choice)), 0o600)
		},
		Uninstall: func(_ context.Context, erase bool) (string, error) {
			h.mutex.Lock()
			h.ran = append(h.ran, fmt.Sprintf("volumes uninstall erase=%t", erase))
			h.mutex.Unlock()
			if erase {
				return "The loop file is erased.", h.Remove(state)
			}
			return "", h.Remove(state)
		},
		Check: func(context.Context) (string, error) {
			_, err := h.ReadFile(state)
			return "A volume was made, mounted, written, read and deleted.", err
		},
	}
}

// passingPreflight is a Server that meets every rule, measured at 2.1 ms, but with one CPU when it must refuse or
// with 443 taken, as an installed Server's proxy takes it.
type passingPreflight struct{ refuse, serving, device bool }

func (p passingPreflight) Facts(context.Context) (v1.Facts, error) {
	cpus := 4
	if p.refuse {
		cpus = 1
	}
	return v1.Facts{OS: v1.OSFacts{ID: "ubuntu", Version: "26.04"}, Arch: "amd64", CPUs: cpus, MemoryBytes: 8 << 30,
		Clock: v1.ClockFacts{Synchronized: true}}, nil
}
func (p passingPreflight) Run(_ context.Context, name string, _ ...string) ([]byte, error) {
	switch {
	case p.device && name == "blockdev":
		return []byte("214748364800\n"), nil
	case name == "findmnt":
		return []byte("8:1\n"), nil
	case name == "lsblk":
		return []byte(`{"blockdevices":[{"name":"/dev/sdb","maj:min":"8:16","mountpoints":[null]}]}`), nil
	case name == "ip":
		return []byte(`[{"dst":"default","gateway":"192.168.1.1","dev":"eth0","flags":[]}]`), nil
	}
	return nil, nil
}
func (passingPreflight) DeviceNumber(string) (string, error) { return "8:16", nil }
func (p passingPreflight) Exists(path string) bool {
	return strings.HasPrefix(path, "/sys/module/") || p.device && path == "/dev/disk/by-id/nvme-data"
}
func (p passingPreflight) ReadFile(path string) ([]byte, error) {
	switch {
	case path == "/sys/fs/cgroup/cgroup.controllers":
		return []byte("cpu io memory pids\n"), nil
	case p.serving && path == "/proc/net/tcp":
		return []byte("  sl  local_address rem_address   st\n   0: 00000000:01BB 00000000:0000 0A\n"), nil
	}
	return []byte{}, nil
}
func (passingPreflight) Filesystem(path string) (preflight.Filesystem, error) {
	if path == "/sys/fs/cgroup" {
		return preflight.Filesystem{Type: "cgroup2"}, nil
	}
	return preflight.Filesystem{Type: "ext4", SizeBytes: 80e9, FreeBytes: 72e9}, nil
}
func (passingPreflight) FsyncRoot(context.Context, string) (preflight.Latency, error) {
	return preflight.Latency{P99: 2140 * time.Microsecond}, nil
}
func (passingPreflight) FsyncVolume(context.Context, string) (preflight.Latency, error) {
	return preflight.Latency{}, errors.New("mkfs.xfs is not installed")
}

// report is one POST /v1/progress the control plane took, with how it was authenticated.
type report struct {
	v1.Progress
	signed bool
}

// controlPlane answers enrollment and takes progress, as the API does.
type controlPlane struct {
	mutex       sync.Mutex
	url         string
	enrollments int
	refuseCode  bool
	// revoked refuses every signed request, as the API does for a revoked or removed Server.
	revoked     bool
	reports     []report
	unavailable int
	// mesh is where the Agent keeps its mesh document: a facts report naming wg0's key makes the Agent apply its first
	// document there, unless noMesh says the control plane never sends one.
	mesh   mesh.Paths
	noMesh bool
	// bundle is where the Agent keeps the Server bundle, which bundle.apply brings once its session reported its
	// facts, unless noBundle says the control plane never sends one.
	bundle   bundle.Store
	noBundle bool
	// noSubnet leaves the container subnet out of the mesh document.
	noSubnet bool
}

func newControlPlane(t *testing.T) *controlPlane {
	plane := &controlPlane{}
	server := httptest.NewServer(http.HandlerFunc(plane.serve))
	t.Cleanup(server.Close)
	plane.url = server.URL
	return plane
}

func (c *controlPlane) serve(response http.ResponseWriter, request *http.Request) {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	body, _ := io.ReadAll(request.Body)
	switch request.URL.Path {
	case "/v1/enroll":
		var enroll v1.EnrollRequest
		if err := v1.Decode(body, &enroll); err != nil || enroll.SetupCode != testCode || c.refuseCode {
			response.WriteHeader(http.StatusForbidden)
			_, _ = response.Write([]byte(`{"error":"A Server named contract-vm is already in this Compute."}`))
			return
		}
		c.enrollments++
		answer, _ := v1.Encode(v1.EnrollAnswer{ServerID: testServerID, ComputeID: testComputeID, Name: "contract-vm"})
		_, _ = response.Write(answer)
	case progressPath:
		if c.unavailable > 0 {
			c.unavailable--
			response.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		var progress v1.Progress
		authorization := request.Header.Get("Authorization")
		if err := v1.Decode(body, &progress); err != nil || authorization == "" {
			response.WriteHeader(http.StatusBadRequest)
			return
		}
		if c.revoked && strings.HasPrefix(authorization, "Fastploy-Agent") {
			response.WriteHeader(http.StatusUnauthorized)
			_, _ = response.Write([]byte(`{"error":"The signed request is refused."}`))
			return
		}
		if authorization != "Bearer "+testCode && !strings.HasPrefix(authorization, "Fastploy-Agent server="+testServerID) {
			response.WriteHeader(http.StatusUnauthorized)
			return
		}
		c.reports = append(c.reports, report{progress, strings.HasPrefix(authorization, "Fastploy-Agent")})
		_, _ = response.Write([]byte(`{"status":"recorded"}`))
	case factsPath:
		var reported v1.FactsReport
		if err := v1.Decode(body, &reported); err != nil ||
			!strings.HasPrefix(request.Header.Get("Authorization"), "Fastploy-Agent server="+testServerID) {
			response.WriteHeader(http.StatusBadRequest)
			return
		}
		if !c.noBundle {
			_ = keepBundle(c.bundle, issued)
		}
		if reported.Mesh != nil && !c.noMesh {
			subnet := &testSubnet
			if c.noSubnet {
				subnet = nil
			}
			_ = saveTestMesh(c.mesh, subnet)
		}
		_, _ = response.Write([]byte(`{"status":"recorded"}`))
	default:
		response.WriteHeader(http.StatusNotFound)
	}
}

func (c *controlPlane) taken() []report {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	reports := slices.Clone(c.reports)
	c.reports = nil
	return reports
}

// states lists each report as "step STATE", with "(code)" for those sent with the setup code.
func states(reports []report) []string {
	out := []string{}
	for _, report := range reports {
		line := report.Step + " " + report.State
		if !report.signed {
			line += " (code)"
		}
		out = append(out, line)
	}
	return out
}

type testBed struct {
	server *fakeServer
	plane  *controlPlane
	config Config
	out    *bytes.Buffer
}

func newTestBed(t *testing.T) *testBed {
	t.Helper()
	root := t.TempDir()
	paths := Paths{
		Identity:    filepath.Join(root, "identity"),
		Journal:     filepath.Join(root, "journal"),
		Agent:       "/var/lib/fastploy/agent",
		Data:        "/var/lib/fastploy",
		Config:      "/etc/fastploy",
		Binary:      "/usr/local/bin/fastploy-agent",
		Unit:        "/etc/systemd/system/fastploy-agent.service",
		SessionFile: "/run/fastploy-agent/session",
		Sysctl:      "/etc/sysctl.d/90-fastploy.conf",
		Updates:     hostpolicy.UpdatesFile,
	}
	executable := filepath.Join(root, "fastploy-agent")
	if err := os.WriteFile(executable, []byte("agent build 1"), 0o755); err != nil {
		t.Fatal(err)
	}
	server := newFakeServer(paths)
	plane := newControlPlane(t)
	plane.mesh = mesh.PathsIn(filepath.Join(root, "mesh"))
	plane.bundle = bundle.Store{Directory: filepath.Join(root, "bundle")}
	hostFacts := testFacts(t)
	hostFacts.Mesh = (&mesh.Mesh{Paths: plane.mesh}).Facts
	out := &bytes.Buffer{}
	return &testBed{server: server, plane: plane, out: out, config: Config{
		AgentsURL: plane.url, SetupCode: testCode, Out: out, Host: server, Preflight: passingPreflight{},
		Facts: hostFacts, Firewall: server.fakeFirewall(), Volumes: server.fakeVolumes(),
		Mesh: Mesh{Paths: plane.mesh, Link: fakeLink{server}}, Runtime: server.fakeRuntime(plane.bundle),
		Network: server.fakeNetwork(plane.mesh), Proxy: server.fakeProxy(), Paths: paths, Erase: SystemErase(),
		Executable:     executable,
		SessionTimeout: 200 * time.Millisecond, SessionPoll: 10 * time.Millisecond, RetryDelay: time.Millisecond,
		Clock: &fakeClock{now: time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)},
	}}
}

// fakeClock's waits end at once and move its time on by what they waited, so no test waits for real time, however
// loaded the machine is. onWait, when set, runs at each wait with the number of waits so far.
type fakeClock struct {
	mutex  sync.Mutex
	now    time.Time
	waits  int
	onWait func(waits int)
}

func (c *fakeClock) Now() time.Time {
	c.mutex.Lock()
	defer c.mutex.Unlock()
	return c.now
}

func (c *fakeClock) After(d time.Duration) <-chan time.Time {
	c.mutex.Lock()
	c.now = c.now.Add(d)
	c.waits++
	waits, onWait, now := c.waits, c.onWait, c.now
	c.mutex.Unlock()
	if onWait != nil {
		onWait(waits)
	}
	ready := make(chan time.Time, 1)
	ready <- now
	return ready
}

func testFacts(t *testing.T) facts.Host {
	root := t.TempDir()
	for name, content := range map[string]string{
		"etc/os-release":                 "ID=ubuntu\nVERSION_ID=\"26.04\"\n",
		"proc/sys/kernel/osrelease":      "7.0.0-44-generic\n",
		"proc/sys/kernel/random/boot_id": "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f\n",
		"proc/meminfo":                   "MemTotal: 8122472 kB\n",
	} {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return facts.Host{
		Root:     root,
		Hostname: func() (string, error) { return "contract-vm", nil },
		Addresses: func() (map[string][]netip.Prefix, error) {
			return map[string][]netip.Prefix{"eth0": {netip.MustParsePrefix("192.168.1.20/24")}}, nil
		},
		ClockSynchronized: func(context.Context) bool { return true },
	}
}

var ctx = context.Background()

func TestInstallRunsEveryStepAndReportsWithTheCodeUntilEnrolled(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	want := []string{"preflight RUNNING (code)", "preflight SUCCEEDED (code)", "enroll RUNNING (code)",
		"enroll SUCCEEDED", "packages RUNNING", "packages SUCCEEDED", "session RUNNING", "session SUCCEEDED",
		"firewall RUNNING", "firewall SUCCEEDED", "volumes RUNNING", "volumes SUCCEEDED", "mesh RUNNING",
		"mesh SUCCEEDED", "runtime RUNNING", "runtime SUCCEEDED", "network RUNNING", "network SUCCEEDED", "proxy RUNNING",
		"proxy SUCCEEDED", "checks RUNNING", "checks SUCCEEDED", "installed RUNNING",
		"installed SUCCEEDED"}
	reports := bed.plane.taken()
	if got := states(reports); !slices.Equal(got, want) {
		t.Fatalf("reports %v,\nwant %v", got, want)
	}
	if detail := reports[1].Detail; detail == nil || !strings.Contains(*detail, "fsync p99: 2.1 ms on the root filesystem") {
		t.Fatalf("the preflight's detail %v", detail)
	}
	files, enabled := bed.server.state()
	server, err := identity.LoadServer(bed.config.Paths.Identity)
	if err != nil || server.ServerID != testServerID || server.AgentsURL != bed.plane.url {
		t.Fatalf("server.json %+v: %v", server, err)
	}
	for path, want := range map[string]string{
		"/usr/local/bin/fastploy-agent":              "agent build 1",
		"/proc/sys/net/ipv4/ip_forward":              "1\n",
		"/proc/sys/fs/inotify/max_user_watches":      "524288\n",
		hostpolicy.UpdatesFile:                       hostpolicy.RenderUpdates(true),
		"/var/lib/fastploy/agent/install.json":       "{\n  \"builds\": false,\n  \"volumeDevice\": \"\",\n  \"wipeVolumeDevice\": false\n}\n",
		"/etc/systemd/system/fastploy-agent.service": "",
		// The Agent's update: its supervisor's template, without which the Agent never names the update.
		update.UnitPath: string(update.Unit),
		"/etc/systemd/system/" + update.BootUnitName: string(update.BootUnit),
	} {
		if content, ok := files[path]; !ok || want != "" && content != want {
			t.Errorf("%s = %q, want %q", path, content, want)
		}
	}
	if !strings.Contains(files["/etc/systemd/system/fastploy-agent.service"], "ExecStart=/usr/local/bin/fastploy-agent run\n") ||
		!enabled[agentUnit] || !enabled[update.BootUnitName] || !bed.server.installed["xfsprogs"] || !bed.server.installed["unattended-upgrades"] {
		t.Fatalf("unit %q, enabled %v", files["/etc/systemd/system/fastploy-agent.service"], enabled)
	}
	if !strings.Contains(bed.out.String(), "Step 12, installed: succeeded") || strings.Contains(bed.out.String(), testCode) {
		t.Fatalf("output:\n%s", bed.out)
	}
}

// Running install twice changes nothing the second time.
func TestInstallTwiceChangesNothingTheSecondTime(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	bed.plane.taken()
	files, enabled := bed.server.state()
	before := len(bed.server.mutations())
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	if changes := bed.server.mutations()[before:]; len(changes) > 0 {
		t.Fatalf("a second install changed %v", changes)
	}
	after, afterEnabled := bed.server.state()
	if !maps.Equal(files, after) || !maps.Equal(enabled, afterEnabled) {
		t.Fatal("a second install changed the Server's files or units")
	}
	if bed.plane.enrollments != 1 {
		t.Fatalf("enrolled %d times", bed.plane.enrollments)
	}
	want := []string{"preflight RUNNING", "preflight SUCCEEDED", "enroll SKIPPED", "packages SKIPPED",
		"session SKIPPED", "firewall SKIPPED", "volumes SKIPPED", "mesh SKIPPED", "runtime SKIPPED", "network SKIPPED",
		"proxy SKIPPED", "checks RUNNING", "checks SUCCEEDED",
		"installed RUNNING",
		"installed SUCCEEDED"}
	if got := states(bed.plane.taken()); !slices.Equal(got, want) {
		t.Fatalf("reports %v,\nwant %v", got, want)
	}
}

func TestARefusedPreflightStopsBeforeAnythingChangesAndReportsWhy(t *testing.T) {
	bed := newTestBed(t)
	bed.config.Preflight = passingPreflight{refuse: true}
	err := RunInstall(ctx, bed.config)
	if !errors.Is(err, ErrStepFailed) || !strings.Contains(err.Error(), "step 1, preflight") {
		t.Fatalf("error %v", err)
	}
	reports := bed.plane.taken()
	if got := states(reports); !slices.Equal(got, []string{"preflight RUNNING (code)", "preflight FAILED (code)"}) {
		t.Fatalf("reports %v", got)
	}
	if detail := reports[1].Detail; detail == nil || *detail != "Resources: 1 CPU, at least 2 CPUs are needed." {
		t.Fatalf("the refusal %+v", reports[1])
	}
	if mutations := bed.server.mutations(); len(mutations) > 0 || bed.plane.enrollments > 0 {
		t.Fatalf("a refused preflight changed %v", mutations)
	}
	if _, err := os.Stat(bed.config.Paths.Identity); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("a refused preflight made keys")
	}
}

func TestARefusedEnrollmentIsReportedWithTheCodeItStillHolds(t *testing.T) {
	bed := newTestBed(t)
	bed.plane.refuseCode = true
	if err := RunInstall(ctx, bed.config); err == nil {
		t.Fatal("installed without an enrollment")
	}
	reports := bed.plane.taken()
	last := reports[len(reports)-1]
	if last.Step != v1.StepEnroll || last.State != v1.ProgressFailed || last.signed ||
		!strings.Contains(*last.Detail, "A Server named contract-vm is already in this Compute.") {
		t.Fatalf("last report %+v", last)
	}
}

func TestInstallWithoutACodeOnAFreshServerIsRefused(t *testing.T) {
	bed := newTestBed(t)
	bed.config.SetupCode = ""
	if err := RunInstall(ctx, bed.config); err == nil || !strings.Contains(err.Error(), "a setup code is needed") {
		t.Fatalf("error %v", err)
	}
}

// A Server installed before passes the preflight with its own ports taken: a second install must too.
func TestASecondInstallChecksAsAnInstalledServer(t *testing.T) {
	bed := newTestBed(t)
	bed.config.Preflight = passingPreflight{serving: true}
	if err := RunInstall(ctx, bed.config); err == nil {
		t.Fatal("a fresh install passed with 443 taken")
	}
	bed.config.Preflight = passingPreflight{}
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	bed.config.Preflight = passingPreflight{serving: true}
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("a second install refused its own port: %v", err)
	}
}

func TestTheSessionStepWaitsForTheWelcomeAndShowsTheAgentsLastMessages(t *testing.T) {
	bed := newTestBed(t)
	bed.server.noSession = true
	err := RunInstall(ctx, bed.config)
	if err == nil || !strings.Contains(err.Error(), "step 4, session") {
		t.Fatalf("error %v", err)
	}
	reports := bed.plane.taken()
	last := reports[len(reports)-1]
	if last.Step != v1.StepSession || last.State != v1.ProgressFailed ||
		!strings.Contains(*last.Detail, "did not open its session within 200ms") ||
		!strings.Contains(*last.Detail, "the session was refused") {
		t.Fatalf("last report %+v", last)
	}
}

// A new binary restarts the Agent, so the session the step waits for is the new Agent's.
func TestANewBinaryRestartsTheAgent(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bed.config.Executable, []byte("agent build 2"), 0o755); err != nil {
		t.Fatal(err)
	}
	before := len(bed.server.mutations())
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	changes := bed.server.mutations()[before:]
	want := []string{"write /usr/local/bin/fastploy-agent", "systemctl enable " + update.BootUnitName,
		"systemctl enable " + agentUnit, "systemctl restart " + agentUnit}
	if !slices.Equal(changes, want) {
		t.Fatalf("changes %v, want %v", changes, want)
	}
}

// install.sh replaces the binary before it runs install with it, so the binary install runs from is the installed
// one: the Agent still running the older binary is what restarts.
func TestAnAgentRunningAnOlderBinaryIsRestarted(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bed.config.Executable, []byte("agent build 2"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := bed.server.WriteFile(bed.config.Paths.Binary, []byte("agent build 2"), 0o755); err != nil {
		t.Fatal(err)
	}
	before := len(bed.server.mutations())
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	changes := bed.server.mutations()[before:]
	want := []string{"systemctl enable " + update.BootUnitName, "systemctl enable " + agentUnit,
		"systemctl restart " + agentUnit}
	if !slices.Equal(changes, want) {
		t.Fatalf("changes %v, want %v", changes, want)
	}
	// Now it runs the installed binary: a third install changes nothing.
	before = len(bed.server.mutations())
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	if changes := bed.server.mutations()[before:]; len(changes) > 0 {
		t.Fatalf("a third install changed %v", changes)
	}
}

// Running the command again with a new setup code on an enrolled Server goes on as that Server and leaves the code
// unused, saying so.
func TestANewCodeOnAnEnrolledServerIsLeftUnused(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	config := bed.config
	config.SetupCode = "FP-WXYZ-WXYZ-WXYZ-WXYZ"
	bed.plane.taken()
	if err := RunInstall(ctx, config); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(bed.out.String(), "This Server is already enrolled as contract-vm; this setup code was not "+
		"used. To move the Server to another Compute, run `fastploy-agent uninstall` first, then the new command.") {
		t.Fatalf("output:\n%s", bed.out)
	}
	if bed.plane.enrollments != 1 {
		t.Fatalf("enrolled %d times", bed.plane.enrollments)
	}
	for _, report := range bed.plane.taken() {
		if !report.signed {
			t.Fatalf("reported with the unused code: %+v", report)
		}
	}
	// The code that enrolled it, as install.sh passes it once that code is spent, says nothing of the kind.
	bed.out.Reset()
	if err := RunInstall(ctx, bed.config); err != nil || strings.Contains(bed.out.String(), "not used") {
		t.Fatalf("%v\n%s", err, bed.out)
	}
}

func TestRepairRestoresEachStepKeepsTheKeysAndReportsSigned(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	bed.plane.taken()
	keys, err := os.ReadFile(filepath.Join(bed.config.Paths.Identity, "ed25519.key"))
	if err != nil {
		t.Fatal(err)
	}
	// Drift: the sysctls reset, the table gone, the Agent stopped.
	_ = bed.server.Remove(bed.config.Paths.Sysctl)
	bed.server.files["/proc/sys/net/ipv4/ip_forward"] = "0\n"
	bed.server.firewall = false
	_, _ = bed.server.Run(ctx, "systemctl", "disable", "--now", agentUnit)
	_ = bed.server.Remove("/etc/fastploy/volumes.json")
	repair := bed.config
	repair.AgentsURL, repair.SetupCode = "", ""
	if err := RunRepair(ctx, repair); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	files, enabled := bed.server.state()
	if files["/proc/sys/net/ipv4/ip_forward"] != "1\n" || files[bed.config.Paths.Sysctl] != sysctlContent() ||
		!bed.server.firewall || !enabled[agentUnit] || files["/etc/fastploy/volumes.json"] == "" {
		t.Fatal("repair did not restore the Server")
	}
	after, _ := os.ReadFile(filepath.Join(bed.config.Paths.Identity, "ed25519.key"))
	if !bytes.Equal(keys, after) || bed.plane.enrollments != 1 {
		t.Fatal("repair changed the Server's keys or enrolled again")
	}
	reports := bed.plane.taken()
	for _, report := range reports {
		if !report.signed {
			t.Fatalf("repair reported %s with the code", report.Step)
		}
	}
	if got := states(reports); !slices.Contains(got, "enroll SKIPPED") || !slices.Contains(got, "firewall SUCCEEDED") {
		t.Fatalf("reports %v", got)
	}
}

// Security updates are the Compute's Security tab's choice: repair turns them on only on a Server that
// never had the setting.
func TestRepairKeepsTheSecurityUpdatesChoice(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	off := hostpolicy.RenderUpdates(false)
	_ = bed.server.WriteFile(hostpolicy.UpdatesFile, []byte(off), 0o644)
	if err := RunRepair(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	if files, _ := bed.server.state(); files[hostpolicy.UpdatesFile] != off {
		t.Fatalf("repair turned security updates back on:\n%s", files[hostpolicy.UpdatesFile])
	}
}

func TestRepairOnAServerNeverInstalledSaysSo(t *testing.T) {
	bed := newTestBed(t)
	if err := RunRepair(ctx, bed.config); err == nil || !strings.Contains(err.Error(), "this Server is not installed") {
		t.Fatalf("error %v", err)
	}
}

func TestRepairUsesTheChoicesInstallKept(t *testing.T) {
	bed := newTestBed(t)
	bed.config.Preflight = passingPreflight{device: true}
	bed.config.Options = preflight.Options{Builds: true, VolumeDevice: "/dev/disk/by-id/nvme-data",
		WipeVolumeDevice: true}
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	repair := bed.config
	repair.Options = preflight.Options{}
	options, err := repair.loadOptions()
	if err != nil || !options.Builds {
		t.Fatalf("options %+v: %v", options, err)
	}
	_ = bed.server.Remove("/etc/fastploy/volumes.json")
	if err := RunRepair(ctx, repair); err != nil {
		t.Fatal(err)
	}
	// Step 6 gets the device and the role install was given; package volumes never wipes a filesystem it made.
	if files, _ := bed.server.state(); files["/etc/fastploy/volumes.json"] !=
		"device=/dev/disk/by-id/nvme-data builds=true wipe=true\n" {
		t.Fatalf("repair's volume choice %q", files["/etc/fastploy/volumes.json"])
	}
}

// Uninstall erases the volume filesystem only when asked to (`--erase-data`, or the cleanup's eraseData).
func TestUninstallErasesTheVolumeFilesystemOnlyWhenAsked(t *testing.T) {
	for _, erase := range []bool{false, true} {
		bed := newTestBed(t)
		if err := RunInstall(ctx, bed.config); err != nil {
			t.Fatal(err)
		}
		uninstall := bed.config
		uninstall.EraseData, uninstall.KeepAgent = erase, true
		if err := RunUninstall(ctx, uninstall); err != nil {
			t.Fatal(err)
		}
		if want := fmt.Sprintf("volumes uninstall erase=%t", erase); !slices.Contains(bed.server.mutations(), want) {
			t.Fatalf("mutations %v, want %q", bed.server.mutations(), want)
		}
		// What was erased is told to the person uninstalling.
		if told := strings.Contains(bed.out.String(), "The loop file is erased."); told != erase {
			t.Fatalf("erase %t, output:\n%s", erase, bed.out)
		}
	}
}

func TestUninstallRemovesEverythingInstallAdded(t *testing.T) {
	bed := newTestBed(t)
	before, _ := bed.server.state()
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	if err := RunUninstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	after, enabled := bed.server.state()
	for path := range after {
		if _, ok := before[path]; !ok {
			t.Errorf("uninstall left %s", path)
		}
	}
	if len(enabled) > 0 || bed.server.firewall {
		t.Fatalf("uninstall left units %v or the table", enabled)
	}
	if _, err := os.Stat(bed.config.Paths.Identity); !errors.Is(err, fs.ErrNotExist) {
		// The fake runs no rm: the identity directory is a real one, removed by `rm -rf` on a Server.
		if !slices.Contains(bed.server.mutations(), "rm -rf --one-file-system "+bed.config.Paths.Identity) {
			t.Fatal("uninstall kept the identity")
		}
	}
	mutations := bed.server.mutations()
	if !slices.Contains(mutations, "systemctl disable --now "+agentUnit) ||
		!slices.Contains(mutations, "rmdir --ignore-fail-on-non-empty /var/lib/fastploy") {
		t.Fatalf("mutations %v", mutations)
	}
}

// The cleanup work's UNINSTALL keeps the Agent, so it can report the result and be finalized.
func TestUninstallKeepingTheAgentLeavesItsIdentityAndSession(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	keep := bed.config
	keep.KeepAgent = true
	if err := RunUninstall(ctx, keep); err != nil {
		t.Fatal(err)
	}
	files, enabled := bed.server.state()
	if _, ok := files[bed.config.Paths.Unit]; !ok || !enabled[agentUnit] || bed.server.firewall {
		t.Fatalf("enabled %v, firewall %v", enabled, bed.server.firewall)
	}
	if _, ok := files[bed.config.Paths.Sysctl]; ok {
		t.Fatal("the sysctl file is still there")
	}
	if _, err := identity.LoadServer(bed.config.Paths.Identity); err != nil {
		t.Fatalf("the identity is gone: %v", err)
	}
	if slices.ContainsFunc(bed.server.mutations(), func(command string) bool { return strings.HasPrefix(command, "rmdir") }) {
		t.Fatal("removed the Agent's directories")
	}
}

// The Agent stops before any other step is undone: a document it applied meanwhile would put back what they removed,
// as the network and proxy documents would.
func TestUninstallStopsTheAgentBeforeItUndoesAnyOtherStep(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	if err := RunUninstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	mutations := bed.server.mutations()
	stopped := slices.Index(mutations, "systemctl disable --now "+agentUnit)
	for _, later := range []string{"runtime uninstall", "systemctl disable --now " + meshUnit, "volumes uninstall erase=false"} {
		if at := slices.Index(mutations, later); stopped < 0 || at < stopped {
			t.Fatalf("%q ran before the Agent stopped: %v", later, mutations[:stopped+1])
		}
	}
}

// leftovers are what an interrupted uninstall can leave: state documents wrote after their steps were undone, the
// runtime's socket directory, and mounts in Fastploy's directories.
func addLeftovers(server *fakeServer) {
	server.mutex.Lock()
	defer server.mutex.Unlock()
	for _, path := range []string{"/var/lib/fastploy/net/config.json", "/var/lib/fastploy/proxy/desired.json",
		"/run/fastploy/containerd.sock", "/var/lib/fastploy-proxy/proxy.json", "/etc/fastploy/tls/compute.pem"} {
		server.files[path] = "left"
	}
	server.files["/proc/self/mounts"] = "/dev/sda1 / ext4 rw 0 0\n" +
		"/dev/loop3 /var/lib/fastploy/volumes xfs rw 0 0\n" +
		"overlay /run/fastploy/containerd/io.containerd.runtime.v2.task/fastploy/r1/rootfs overlay rw 0 0\n" +
		"tmpfs /var/lib/fastployed tmpfs rw 0 0\n"
}

func fastployFiles(files map[string]string) []string {
	var left []string
	for path := range files {
		for _, directory := range SystemErase().Directories {
			if strings.HasPrefix(path, directory+"/") {
				left = append(left, path)
			}
		}
	}
	slices.Sort(left)
	return left
}

// --erase-data removes everything Fastploy left that no step owns: its mounts, its nftables tables and its
// directories, and nothing outside them.
func TestUninstallWithEraseDataLeavesNothingOfFastploy(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	addLeftovers(bed.server)
	erase := bed.config
	erase.EraseData = true
	if err := RunUninstall(ctx, erase); err != nil {
		t.Fatal(err)
	}
	files, _ := bed.server.state()
	if left := fastployFiles(files); len(left) > 0 {
		t.Fatalf("uninstall --erase-data left %v", left)
	}
	mutations := bed.server.mutations()
	for _, want := range []string{
		"umount -l /run/fastploy/containerd/io.containerd.runtime.v2.task/fastploy/r1/rootfs",
		"umount -l /var/lib/fastploy/volumes", "nft destroy table inet fastploy", "nft destroy table ip fastploy_vip",
		"nft destroy table ip fastploy_policy", "nft destroy table ip fastploy_ports",
		"rm -rf --one-file-system /run/fastploy", "rm -rf --one-file-system /var/lib/fastploy",
	} {
		if !slices.Contains(mutations, want) {
			t.Errorf("no %q in %v", want, mutations)
		}
	}
	for _, kept := range []string{"umount -l /", "umount -l /var/lib/fastployed"} {
		if slices.Contains(mutations, kept) {
			t.Errorf("unmounted what is not Fastploy's: %q", kept)
		}
	}
}

// A mount below one the erase unmounted lazily is gone with it by its turn, which is not a failure.
func TestUninstallWithEraseDataPassesAMountAlreadyGone(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	addLeftovers(bed.server)
	nested := "/run/fastploy/image-mounts/r1/pg_cron"
	bed.server.mutex.Lock()
	bed.server.files["/proc/self/mounts"] += "/dev/loop9 " + nested + " ext4 ro 0 0\n"
	bed.server.failOnce["umount -l "+nested] = "umount: " + nested + ": not mounted."
	bed.server.mutex.Unlock()
	erase := bed.config
	erase.EraseData = true
	if err := RunUninstall(ctx, erase); err != nil {
		t.Fatal(err)
	}
}

// The cleanup work's UNINSTALL with eraseData erases the same, but keeps the Agent's identity and its directory for
// FINALIZE.
func TestUninstallKeepingTheAgentErasesEverythingButTheAgent(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	addLeftovers(bed.server)
	erase := bed.config
	erase.EraseData, erase.KeepAgent = true, true
	if err := RunUninstall(ctx, erase); err != nil {
		t.Fatal(err)
	}
	files, enabled := bed.server.state()
	want := []string{"/var/lib/fastploy/agent/install.json"}
	if left := fastployFiles(files); !slices.Equal(left, want) {
		t.Fatalf("left %v, want only the Agent's %v", left, want)
	}
	if _, err := identity.LoadServer(bed.config.Paths.Identity); err != nil || !enabled[agentUnit] {
		t.Fatalf("the Agent's identity (%v) or its unit (enabled %v) is gone", err, enabled)
	}
}

func TestProgressIsRetriedWhileTheControlPlaneIsUnavailable(t *testing.T) {
	bed := newTestBed(t)
	bed.plane.unavailable = 2
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	if got := states(bed.plane.taken()); len(got) != 24 || got[0] != "preflight RUNNING (code)" {
		t.Fatalf("reports %v", got)
	}
}

func TestAReportTheControlPlaneRefusesDoesNotStopTheInstall(t *testing.T) {
	bed := newTestBed(t)
	bed.config.SetupCode = "FP-WXYZ-WXYZ-WXYZ-WXYZ"
	bed.plane.refuseCode = true
	_ = RunInstall(ctx, bed.config)
	if !strings.Contains(bed.out.String(), "(not shown in Fastploy: refused (401)") {
		t.Fatalf("output:\n%s", bed.out)
	}
}

func TestTheInstallJSONIsTheOptionsOnly(t *testing.T) {
	data, err := json.Marshal(preflight.Options{Installed: true, DataLocation: "/srv", VolumeDevice: "/dev/disk/by-id/x"})
	if err != nil || string(data) != `{"builds":false,"volumeDevice":"/dev/disk/by-id/x","wipeVolumeDevice":false}` {
		t.Fatalf("%s %v", data, err)
	}
}

// A Server removed from Fastploy keeps its old identity until it is uninstalled: installing it again with a new
// code must say so rather than skip enrollment and fail later.
func TestInstallingARevokedServerAgainSaysToUninstallFirst(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	bed.plane.revoked = true
	before := len(bed.server.mutations())
	err := RunInstall(ctx, bed.config)
	if err == nil || !strings.Contains(err.Error(), "run `fastploy-agent uninstall` first") {
		t.Fatalf("error %v", err)
	}
	if changes := bed.server.mutations()[before:]; len(changes) > 0 {
		t.Fatalf("changed %v", changes)
	}
}

// The dashboard's command run again carries no flags: an installed Server keeps the choices it was installed with.
func TestASecondInstallKeepsTheChoicesOfTheFirst(t *testing.T) {
	bed := newTestBed(t)
	bed.config.Options = preflight.Options{Builds: true, VolumeDevice: "/dev/disk/by-id/nvme-data"}
	bed.config.Preflight = passingPreflight{device: true}
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	again := bed.config
	again.Options = preflight.Options{}
	if err := RunInstall(ctx, again); err != nil {
		t.Fatal(err)
	}
	options, err := again.loadOptions()
	if err != nil || !options.Builds || options.VolumeDevice != "/dev/disk/by-id/nvme-data" {
		t.Fatalf("options %+v: %v", options, err)
	}
}

// A crash in the middle of apt leaves dpkg interrupted, and apt refuses to run until it is configured:
// install configures it first, waiting while another process holds dpkg's lock.
func TestPackagesConfigureAnInterruptedDpkgFirst(t *testing.T) {
	bed := newTestBed(t)
	bed.config.CommandPoll = time.Millisecond
	bed.server.failOnce["dpkg --configure -a"] = "dpkg: error: dpkg frontend lock was locked by another process with pid 812"
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	mutations := bed.server.mutations()
	configure := slices.Index(mutations, "dpkg --configure -a")
	update := slices.IndexFunc(mutations, func(command string) bool { return strings.HasSuffix(command, " update") })
	if configure < 0 || update < 0 || configure > update {
		t.Fatalf("commands %v", mutations)
	}
	if slices.Index(mutations[configure+1:], "dpkg --configure -a") < 0 {
		t.Fatalf("did not wait for the lock and try again: %v", mutations)
	}
}

func TestADpkgThatCannotBeConfiguredFailsThePackagesStep(t *testing.T) {
	bed := newTestBed(t)
	bed.server.failing["dpkg --configure -a"] = true
	err := RunInstall(ctx, bed.config)
	if err == nil || !strings.Contains(err.Error(), "step 3, packages") {
		t.Fatalf("error %v", err)
	}
}

// The session brings the Agent its firewall work at once, so nft is there before the session opens.
func TestTheAgentsSessionOpensOnlyOnceItsToolsAreInstalled(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	mutations := bed.server.mutations()
	nftables := slices.IndexFunc(mutations, func(command string) bool {
		return strings.Contains(command, " install ") && strings.Contains(command, "nftables")
	})
	started := slices.Index(mutations, "systemctl restart "+agentUnit)
	if nftables < 0 || started < 0 || nftables > started || bed.server.lockdown != hostpolicy.LockdownStandard {
		t.Fatalf("the Agent started before its tools were there (lockdown %q): %v", bed.server.lockdown, mutations)
	}
}

// The firewall step ends only once the control plane's lockdown is live, which may wait behind the Server bundle's
// download.
func TestTheFirewallStepWaitsForTheLockdownsRules(t *testing.T) {
	for lockdown, detail := range map[string]string{
		hostpolicy.LockdownStrict: "The firewall protects the Server's private ports.",
		hostpolicy.LockdownOff:    "The firewall is loaded. The Compute's lockdown is off, so it leaves the Server's ports open.",
	} {
		t.Run(lockdown, func(t *testing.T) {
			bed := newTestBed(t)
			bed.server.noLockdown = true
			bed.config.Runtime.BundleTimeout = time.Second
			waits := 0
			bed.config.Clock.(*fakeClock).onWait = func(int) {
				if waits++; waits == 50 {
					bed.server.applyLockdown(lockdown)
				}
			}
			if err := RunInstall(ctx, bed.config); err != nil {
				t.Fatalf("%v\n%s", err, bed.out)
			}
			reports := bed.plane.taken()
			done := slices.IndexFunc(reports, func(r report) bool {
				return r.Step == v1.StepFirewall && r.State == v1.ProgressSucceeded
			})
			if done < 0 || *reports[done].Detail != detail || waits < 50 {
				t.Fatalf("reports %v after %d waits\n%s", states(reports), waits, bed.out)
			}
		})
	}
}

// An install never claims a protection that is not there: not without the lockdown's rules, nor when the table is gone
// right after it was loaded. Repair claims no more than install.
func TestAFirewallWithoutItsRulesFailsTheStepWithTheAgentsMessages(t *testing.T) {
	for reason, broken := range map[string]func(*fakeServer){
		"the Agent has not applied the Compute's lockdown": func(h *fakeServer) { h.lockdown, h.noLockdown = "", true },
		"the firewall's rules are not loaded":              func(h *fakeServer) { h.flushed = true },
	} {
		for name, run := range map[string]func(context.Context, Config) error{"install": RunInstall, "repair": RunRepair} {
			t.Run(name+", "+reason, func(t *testing.T) {
				bed := newTestBed(t)
				if name == "repair" {
					if err := RunInstall(ctx, bed.config); err != nil {
						t.Fatal(err)
					}
				}
				broken(bed.server)
				err := run(ctx, bed.config)
				if !errors.Is(err, ErrStepFailed) || !strings.Contains(err.Error(), "step 5, firewall") {
					t.Fatalf("error %v", err)
				}
				reports := bed.plane.taken()
				last := reports[len(reports)-1]
				if last.Step != v1.StepFirewall || last.State != v1.ProgressFailed ||
					!strings.Contains(*last.Detail, "the firewall does not protect this Server: "+reason) ||
					!strings.Contains(*last.Detail, "the session was refused") {
					t.Fatalf("last report %+v", last)
				}
			})
		}
	}
}

// FINALIZE's unit removes the journal: it waits until the control plane accepted FINALIZE's result, or gives up
// after a while so a Server whose control plane is gone is still removed.
func TestFinalizeWaitsForItsResultThenRemovesEverything(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	_ = bed.server.WriteFile("/etc/systemd/system/fastploy-finalize.timer", []byte("[Timer]\n"), 0o644)
	_ = bed.server.WriteFile("/etc/systemd/system/fastploy-finalize.service", []byte("[Service]\n"), 0o644)
	journal, err := work.OpenJournal(bed.config.Paths.Journal)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := journal.Create(work.Entry{Work: v1.Work{ID: cleanupWorkID, Kind: v1.KindCleanup}, Attempt: 1,
		State: v1.ResultSucceeded}); err != nil {
		t.Fatal(err)
	}
	finalize := bed.config
	finalize.FinalizeWork, finalize.FinalizeWait, finalize.SessionPoll = cleanupWorkID, 10*time.Minute, time.Second
	// The control plane accepts the result while finalize waits for the third time: until then nothing is removed.
	finalize.Clock = &fakeClock{now: time.Now(), onWait: func(waits int) {
		if waits != 3 {
			return
		}
		if files, _ := bed.server.state(); files[bed.config.Paths.Unit] == "" {
			t.Error("removed the Agent before its result was delivered")
		}
		if _, err := journal.Update(cleanupWorkID, func(e *work.Entry) { e.Acknowledged = "1:SUCCEEDED" }); err != nil {
			t.Error(err)
		}
	}}
	if err := RunUninstall(ctx, finalize); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(bed.out.String(), "did not take FINALIZE's result in time") {
		t.Fatalf("gave up waiting:\n%s", bed.out)
	}
	files, _ := bed.server.state()
	for _, path := range []string{"/etc/systemd/system/fastploy-finalize.timer", "/etc/systemd/system/fastploy-finalize.service",
		bed.config.Paths.Unit} {
		if _, ok := files[path]; ok {
			t.Errorf("finalize left %s", path)
		}
	}
	// With no control plane to accept it, finalize still removes the Agent after its wait.
	bed = newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	finalize = bed.config
	finalize.FinalizeWork, finalize.FinalizeWait, finalize.SessionPoll = cleanupWorkID, 10*time.Minute, time.Second
	if err := RunUninstall(ctx, finalize); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(bed.out.String(), "did not take FINALIZE's result in time") {
		t.Fatalf("did not say it gave up:\n%s", bed.out)
	}
}

// Step 7, the mesh: wg0's key made once, fastploy-mesh.service written, enabled and started before the runtime,
// the key sent in a facts report, and the step done once the Agent applied the first mesh document.
func TestTheMeshStepSendsWg0sKeyAndWaitsForTheFirstDocument(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	key, err := mesh.LoadKey(bed.plane.mesh)
	if err != nil {
		t.Fatal(err)
	}
	files, enabled := bed.server.state()
	unit := files["/etc/systemd/system/"+meshUnit]
	if !enabled[meshUnit] || !bed.server.wg0 || !strings.Contains(unit, "ExecStart=/usr/local/bin/fastploy-agent boot mesh\n") ||
		!strings.Contains(unit, "Before=fastploy-containerd.service fastploy-agent.service\n") {
		t.Fatalf("unit %q, enabled %v, wg0 %t", unit, enabled, bed.server.wg0)
	}
	if !strings.Contains(bed.out.String(), "wg0 is up as 10.192.37.4/24 with 0 direct peers.") {
		t.Fatalf("output:\n%s", bed.out)
	}
	// Repair keeps the key.
	if err := RunRepair(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	if again, err := mesh.LoadKey(bed.plane.mesh); err != nil || again != key {
		t.Fatalf("repair replaced wg0's key: %v", err)
	}
}

// saveTestMesh is the mesh document the Agent applied, as the fake control plane's answer to the facts makes it.
func saveTestMesh(paths mesh.Paths, subnet *string) error {
	return mesh.SaveState(paths, mesh.State{Revision: "sha256:1", Document: v1.MeshConfig{
		Self: v1.MeshSelf{Address: "10.192.37.4/24", ListenPort: 51820, ContainerSubnet: subnet,
			Forward: []v1.MeshForward{}},
		Peers: []v1.MeshPeer{}}})
}

// The Agent runs its work one item at a time, and the Server bundle's download comes first: on a slow link the mesh
// document waits behind it, so step 7 waits as long as step 8 waits for the bundle.
func TestTheMeshStepWaitsForADocumentHeldBackByTheBundlesDownload(t *testing.T) {
	bed := newTestBed(t)
	bed.plane.noMesh = true
	bed.config.Runtime.BundleTimeout = time.Second
	clock := bed.config.Clock.(*fakeClock)
	var meshWaits int
	clock.onWait = func(int) {
		if _, err := mesh.LoadKey(bed.plane.mesh); err != nil {
			return
		}
		// Step 7 began: the document comes well after the session's 200 ms.
		if meshWaits++; meshWaits == 50 {
			_ = saveTestMesh(bed.plane.mesh, &testSubnet)
		}
	}
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
}

func TestAMeshDocumentThatNeverComesFailsTheStepWithTheAgentsMessages(t *testing.T) {
	bed := newTestBed(t)
	bed.plane.noMesh = true
	err := RunInstall(ctx, bed.config)
	if err == nil || !strings.Contains(bed.out.String(), "the Agent applied no mesh document within 200ms") ||
		!strings.Contains(bed.out.String(), "the session was refused") {
		t.Fatalf("%v\n%s", err, bed.out)
	}
}

func TestUninstallDeletesWg0ItsUnitAndItsKey(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	if err := RunUninstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	files, enabled := bed.server.state()
	if _, ok := files["/etc/systemd/system/"+meshUnit]; ok || enabled[meshUnit] || bed.server.wg0 {
		t.Fatalf("uninstall left the mesh: enabled %v, wg0 %t", enabled, bed.server.wg0)
	}
	if !slices.Contains(bed.server.mutations(), "rm -rf --one-file-system "+bed.plane.mesh.Directory) {
		t.Fatalf("mutations %v", bed.server.mutations())
	}
}

// Step 8: Fastploy's containerd from the runtime's programs of the Server bundle the session brought, which
// repair and a second install keep, and uninstall removes with the bundle.
func TestTheRuntimeStepInstallsContainerdFromTheBundleTheSessionBrought(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	files, _ := bed.server.state()
	if source := files["/etc/fastploy/containerd/config.toml"]; source != filepath.Join(bed.plane.bundle.Directory, "0.8.0") {
		t.Fatalf("installed from %q", source)
	}
	if !strings.Contains(bed.out.String(), "Fastploy's containerd v2.4.3 runs from Server bundle 0.8.0.") {
		t.Fatalf("output:\n%s", bed.out)
	}
	// A program of the bundle that changed on disk is downloaded again by the next bundle.apply: until then the step
	// is not in place, and repair waits for it.
	program := filepath.Join(bed.plane.bundle.Directory, "0.8.0", "runc")
	if err := os.WriteFile(program, []byte("changed"), 0o600); err != nil {
		t.Fatal(err)
	}
	bed.config.Clock.(*fakeClock).onWait = func(int) { _ = keepBundle(bed.plane.bundle, issued) }
	if err := RunRepair(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	if data, _ := os.ReadFile(program); string(data) != "runc amd64" {
		t.Fatalf("runc is %q", data)
	}
	if err := RunUninstall(ctx, bed.config); err != nil {
		t.Fatal(err)
	}
	mutations := bed.server.mutations()
	if !slices.Contains(mutations, "runtime uninstall") ||
		!slices.Contains(mutations, "rm -rf --one-file-system "+bed.plane.bundle.Directory) {
		t.Fatalf("mutations %v", mutations)
	}
	if slices.Index(mutations, "runtime uninstall") > slices.Index(mutations, "delete wg0") {
		t.Fatal("the runtime was uninstalled after the mesh it starts after")
	}
}

func TestABundleThatNeverComesFailsTheRuntimeStepWithTheAgentsMessages(t *testing.T) {
	bed := newTestBed(t)
	bed.plane.noBundle = true
	err := RunInstall(ctx, bed.config)
	if err == nil || !strings.Contains(bed.out.String(), "the Agent did not receive the Server bundle with the "+
		"container runtime within 200ms (this Server holds no Server bundle yet)") ||
		!strings.Contains(bed.out.String(), "the session was refused") {
		t.Fatalf("%v\n%s", err, bed.out)
	}
}

// Install, repair and every role change check the bundle's expiry.
func TestTheRuntimeStepRefusesAnExpiredBundleAndAnUnsynchronizedClock(t *testing.T) {
	bed := newTestBed(t)
	bed.config.Clock = &fakeClock{now: issued.Add(bundle.Validity)}
	if err := RunInstall(ctx, bed.config); err == nil || !strings.Contains(bed.out.String(), "expired at 2027-05-30T10:00:00Z") {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	bed = newTestBed(t)
	bed.config.Facts.ClockSynchronized = func(context.Context) bool { return false }
	if err := RunInstall(ctx, bed.config); err == nil || !strings.Contains(bed.out.String(), "clock is not synchronized") {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	if files, _ := bed.server.state(); files["/etc/fastploy/containerd/config.toml"] != "" {
		t.Fatal("an unusable bundle installed the runtime")
	}
}

func TestStep9GivesFp0TheSubnetOfTheMeshDocument(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	reports := bed.plane.taken()
	index := slices.IndexFunc(reports, func(r report) bool {
		return r.Step == v1.StepNetwork && r.State == v1.ProgressSucceeded
	})
	if index < 0 || reports[index].Detail == nil ||
		*reports[index].Detail != "Containers take their addresses from 10.42.4.0/23; fp0 holds 10.42.4.1 and 10.42.4.2." {
		t.Fatalf("reports %+v", reports)
	}
	if up, err := bed.config.Network.Installed(netip.MustParsePrefix(testSubnet)); !up || err != nil {
		t.Fatalf("fp0 is not up: %v", err)
	}
}

func TestAMeshDocumentWithoutASubnetFailsStep9WithTheAgentsMessages(t *testing.T) {
	bed := newTestBed(t)
	bed.plane.noSubnet = true
	err := RunInstall(ctx, bed.config)
	if err == nil || !strings.Contains(bed.out.String(), "the mesh document names no container subnet after 200ms") {
		t.Fatalf("%v\n%s", err, bed.out)
	}
}

// A build loads its AppArmor profile with apparmor_parser where Ubuntu restricts unprivileged user namespaces, so the
// packages step installs AppArmor's tools on a Server whose image left them out, such as a minimal or container image.
func TestInstallInstallsAppArmorsToolsForBuilds(t *testing.T) {
	bed := newTestBed(t)
	if err := RunInstall(ctx, bed.config); err != nil {
		t.Fatalf("%v\n%s", err, bed.out)
	}
	if !bed.server.installed["apparmor"] {
		t.Fatalf("installed %v", bed.server.installed)
	}
}

// Repair succeeds on a Server whose files a power cut damaged, the install's choices included: they come from the
// volume filesystem's record. With both damaged, a loop file still holds the volumes; on a Server without one repair
// asks for the device, and an install that names it goes on.
func TestRepairGoesOnWithDamagedFiles(t *testing.T) {
	for name, damaged := range map[string]string{"empty": "", "truncated": `{"revision":"sha2`,
		"garbage": strings.Repeat("\x00", 64)} {
		t.Run(name, func(t *testing.T) {
			bed := newTestBed(t)
			bed.config.Preflight = passingPreflight{device: true}
			bed.config.Options = preflight.Options{Builds: true, VolumeDevice: "/dev/disk/by-id/nvme-data"}
			if err := RunInstall(ctx, bed.config); err != nil {
				t.Fatal(err)
			}
			repair := bed.config
			repair.Options = preflight.Options{}
			record := []byte(`{"device":"/dev/disk/by-id/nvme-data","builds":true,"phase":"made"}`)
			_ = bed.server.WriteFile("/etc/fastploy/volumes.json", record, 0o600)
			_ = bed.server.WriteFile(repair.optionsFile(), []byte(damaged), 0o600)
			if options, err := repair.loadOptions(); err != nil || !reflect.DeepEqual(options, bed.config.Options) {
				t.Fatalf("options %+v: %v", options, err)
			}
			if err := os.WriteFile(bed.plane.mesh.State, []byte(damaged), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := RunRepair(ctx, repair); err != nil {
				t.Fatalf("%v\n%s", err, bed.out)
			}
			var kept preflight.Options
			if data, err := bed.server.ReadFile(repair.optionsFile()); err != nil || json.Unmarshal(data, &kept) != nil ||
				!reflect.DeepEqual(kept, bed.config.Options) {
				t.Fatalf("repair kept the choices %+v: %v", kept, err)
			}

			_ = bed.server.WriteFile(repair.optionsFile(), []byte(damaged), 0o600)
			_ = bed.server.WriteFile("/etc/fastploy/volumes.json", []byte(damaged), 0o600)
			if err := RunRepair(ctx, repair); err == nil || !strings.Contains(err.Error(), "--volume-device") {
				t.Fatalf("both damaged: %v", err)
			}
			if err := RunInstall(ctx, repair); err == nil || !strings.Contains(err.Error(), "--volume-device") {
				t.Fatalf("installed again without the device: %v", err)
			}
			if err := RunInstall(ctx, bed.config); err != nil {
				t.Fatalf("installed again with the device: %v\n%s", err, bed.out)
			}
			if options, err := repair.loadOptions(); err != nil || !reflect.DeepEqual(options, bed.config.Options) {
				t.Fatalf("options %+v: %v", options, err)
			}

			_ = bed.server.WriteFile(repair.optionsFile(), []byte(damaged), 0o600)
			_ = bed.server.WriteFile("/etc/fastploy/volumes.json", []byte(damaged), 0o600)
			_ = bed.server.WriteFile("/var/lib/fastploy/volumes.img", nil, 0o600)
			if options, err := repair.loadOptions(); err != nil || options.VolumeDevice != "" {
				t.Fatalf("with a loop file: %+v, %v", options, err)
			}
		})
	}
}
