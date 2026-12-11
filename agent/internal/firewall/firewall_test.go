package firewall

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

type fakeInfo struct{}

func (fakeInfo) Name() string       { return "" }
func (fakeInfo) Size() int64        { return 0 }
func (fakeInfo) Mode() fs.FileMode  { return 0o644 }
func (fakeInfo) ModTime() time.Time { return time.Time{} }
func (fakeInfo) IsDir() bool        { return false }
func (fakeInfo) Sys() any           { return nil }

// fakeHost is a Server as its files and the commands run on it. live is the table nft holds: the file `nft -f` last
// loaded, so a test sees what is live, not only what was written.
type fakeHost struct {
	mutex   sync.Mutex
	files   map[string]string
	outputs map[string]string
	failing map[string]bool
	ran     []string
	live    string
	// stateAtLoad is the state file as it was when `nft -f` last ran.
	stateAtLoad string
	// unlocked lists the reads and writes of the state file made while no change held the firewall's lock.
	unlocked []string
	// onRun runs as the command does, as systemd starts a unit's ExecStart.
	onRun map[string]func() error
}

const listTable = nft + " -s -t list table inet fastploy"

// packagedConfig is Ubuntu 26.04's /etc/nftables.conf as the nftables package installs it.
const packagedConfig = `#!/usr/sbin/nft -f

flush ruleset

table inet filter {
	chain input {
		type filter hook input priority filter;
	}
}
`

func md5Hex(content string) string {
	sum := md5.Sum([]byte(content))
	return hex.EncodeToString(sum[:])
}

// ubuntu is a Server with nftables installed and its packaged configuration.
func ubuntu() *fakeHost {
	return &fakeHost{
		files: map[string]string{nft: "", systemConfig: packagedConfig},
		outputs: map[string]string{
			"dpkg-query -W -f=${Conffiles}\n nftables": " /etc/nftables.conf " + md5Hex(packagedConfig) + "\n",
		},
		failing: map[string]bool{},
	}
}

// lockHeld reports whether a change holds the firewall's lock: a lock of its own, taken without waiting, fails then.
func lockHeld() bool {
	file, err := os.Open(lockFile)
	if err != nil {
		return false
	}
	defer file.Close()
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return true
	}
	_ = syscall.Flock(int(file.Fd()), syscall.LOCK_UN)
	return false
}

// touch records an access to the state file made without the lock. h.mutex is held.
func (h *fakeHost) touch(operation, path string) {
	if path == stateFile && !lockHeld() {
		h.unlocked = append(h.unlocked, operation)
	}
}

func (h *fakeHost) ReadFile(path string) ([]byte, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.touch("read", path)
	content, ok := h.files[path]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return []byte(content), nil
}

func (h *fakeHost) Stat(path string) (fs.FileInfo, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	if _, ok := h.files[path]; !ok {
		return nil, fs.ErrNotExist
	}
	return fakeInfo{}, nil
}

func (h *fakeHost) Glob(pattern string) ([]string, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	matches := []string{}
	for name := range h.files {
		if ok, _ := path.Match(pattern, name); ok {
			matches = append(matches, name)
		}
	}
	sort.Strings(matches)
	return matches, nil
}

func (h *fakeHost) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	command := strings.TrimSpace(name + " " + strings.Join(args, " "))
	h.ran = append(h.ran, command)
	if h.failing[command] {
		return nil, errors.New("exit status 1")
	}
	if run := h.onRun[command]; run != nil {
		h.mutex.Unlock()
		err := run()
		h.mutex.Lock()
		return nil, err
	}
	switch {
	case name == nft && len(args) == 2 && args[0] == "-f":
		h.live, h.stateAtLoad = h.files[args[1]], h.files[stateFile]
	case command == listTable && h.live == "":
		return nil, errors.New("exit status 1")
	case command == listTable:
		return []byte(h.live), nil
	}
	return []byte(h.outputs[command]), nil
}

func (h *fakeHost) DiskUsedPercent(string) (int, error) { return 0, nil }

func (h *fakeHost) WriteFile(path string, content []byte, _ os.FileMode) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.touch("write", path)
	h.files[path] = string(content)
	return nil
}

func (h *fakeHost) Remove(path string) error {
	h.mutex.Lock()
	defer h.mutex.Unlock()
	h.touch("remove", path)
	delete(h.files, path)
	return nil
}

func (h *fakeHost) state(t *testing.T) State {
	t.Helper()
	var state State
	if err := json.Unmarshal([]byte(h.files[stateFile]), &state); err != nil {
		t.Fatalf("state: %v", err)
	}
	return state
}

var ctx = context.Background()

func installed(t *testing.T) *fakeHost {
	t.Helper()
	host := ubuntu()
	if err := Install(ctx, host); err != nil {
		t.Fatal(err)
	}
	host.ran = nil
	return host
}

func TestEveryChangeChecksThenLoadsTheWholeTableAndRestartsNoUnit(t *testing.T) {
	host := installed(t)
	desired := *standard()
	if err := ApplySecurity(ctx, host, desired); err != nil {
		t.Fatal(err)
	}
	if err := Fence(ctx, host); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"/usr/sbin/nft -c -f " + candidateFile, "/usr/sbin/nft -f " + candidateFile, listTable,
		"/usr/sbin/nft -c -f " + candidateFile, "/usr/sbin/nft -f " + candidateFile, listTable,
	}
	if !slices.Equal(host.ran, want) {
		t.Fatalf("ran %q", host.ran)
	}
	rendered := Render(State{Fenced: true, Security: &desired})
	if host.live != rendered || host.files[tableFile] != rendered {
		t.Fatalf("live:\n%s\nfile:\n%s", host.live, host.files[tableFile])
	}
	if _, left := host.files[candidateFile]; left {
		t.Fatal("the candidate file was left behind")
	}
}

func TestATableNftRefusesChangesNothing(t *testing.T) {
	host := installed(t)
	before, live, state := host.files[tableFile], host.live, host.files[stateFile]
	host.failing["/usr/sbin/nft -c -f "+candidateFile] = true
	if err := ApplySecurity(ctx, host, *standard()); err == nil || !strings.Contains(err.Error(), "refused") {
		t.Fatalf("err = %v", err)
	}
	if slices.Contains(host.ran, "/usr/sbin/nft -f "+candidateFile) {
		t.Fatal("loaded a table nft refused")
	}
	if host.files[tableFile] != before || host.live != live || host.files[stateFile] != state {
		t.Fatal("a refused table changed the Server")
	}

	host.failing = map[string]bool{"/usr/sbin/nft -f " + candidateFile: true}
	if err := Fence(ctx, host); err == nil || host.files[tableFile] != before || host.files[stateFile] != state {
		t.Fatalf("a table that did not load was kept: %v", err)
	}
}

func TestFencingKeepsTheSecurityStateAndANewSecurityStateKeepsTheFence(t *testing.T) {
	host := installed(t)
	if err := ApplySecurity(ctx, host, *standard()); err != nil {
		t.Fatal(err)
	}
	if err := Fence(ctx, host); err != nil {
		t.Fatal(err)
	}
	if state := host.state(t); !state.Fenced || state.Security == nil || state.Security.Revision != "rev-1" {
		t.Fatalf("after fencing: %+v", state)
	}
	next := *standard()
	next.Revision = "rev-2"
	if err := ApplySecurity(ctx, host, next); err != nil {
		t.Fatal(err)
	}
	if state := host.state(t); !state.Fenced || state.Security.Revision != "rev-2" {
		t.Fatalf("after a new security state: %+v", state)
	}
	if !strings.Contains(host.live, "tcp dport { 80, 443") {
		t.Fatal("a new security state opened web traffic on a fenced Server")
	}
}

func TestBootLoadsTheTableFromTheStateItKept(t *testing.T) {
	if err := Boot(ctx, ubuntu()); err == nil || !strings.Contains(err.Error(), "not installed") {
		t.Fatalf("booted without a state: %v", err)
	}
	host := installed(t)
	if err := ApplySecurity(ctx, host, *standard()); err != nil {
		t.Fatal(err)
	}
	// A reboot: the kernel holds no table, and the file may be older than this Agent's rendering.
	host.live, host.files[tableFile] = "", "# an older rendering\n"
	if err := Boot(ctx, host); err != nil {
		t.Fatal(err)
	}
	if want := Render(State{Security: standard()}); host.live != want || host.files[tableFile] != want {
		t.Fatalf("booted:\n%s", host.live)
	}
	host.files[stateFile] = `{"security":{"revision":"r","lockdown":"PARANOID"}}`
	if err := Boot(ctx, host); err == nil {
		t.Fatal("booted from a state it would not have written")
	}
}

func TestInstallScopesThePackagedConfigurationAndWiresTheUnits(t *testing.T) {
	host := ubuntu()
	if err := Install(ctx, host); err != nil {
		t.Fatal(err)
	}
	if host.files[savedConfig] != packagedConfig || strings.Contains(host.files[systemConfig], "flush ruleset") ||
		!strings.Contains(host.files[systemConfig], "table inet filter") {
		t.Fatalf("configuration:\n%s", host.files[systemConfig])
	}
	if host.files[managedHash] != sha256Hex([]byte(host.files[systemConfig]))+"\n" {
		t.Fatal("the scoped configuration's hash is not kept")
	}
	if host.live != Render(State{}) || host.files[combinedFile] != combinedContent {
		t.Fatalf("live:\n%s", host.live)
	}
	for path, content := range map[string]string{
		unitFile: "Before=network-pre.target fastploy-containerd.service\nWants=network-pre.target\n" +
			"After=local-fs.target nftables.service\nStartLimitIntervalSec=0\n[Service]\nType=oneshot\n" +
			"RemainAfterExit=yes\nExecStart=/usr/local/bin/fastploy-agent boot firewall\nTimeoutStartSec=1min\n",
		nftablesDropIn: "ExecReload=\nExecReload=/usr/local/bin/fastploy-agent boot nftables\nExecStop=\n",
	} {
		if !strings.Contains(host.files[path], content) {
			t.Errorf("%s has no %q:\n%s", path, content, host.files[path])
		}
	}
	// The firewall's unit orders itself before containerd's; it writes no drop-in into any other unit.
	for path := range host.files {
		if strings.HasPrefix(path, "/etc/systemd/system/") && path != unitFile && path != nftablesDropIn {
			t.Errorf("wrote %s", path)
		}
	}
	for _, command := range []string{"/usr/sbin/nft -c -f " + combinedFile, "systemctl daemon-reload",
		"systemctl enable --now " + unitName} {
		if !slices.Contains(host.ran, command) {
			t.Errorf("did not run %q", command)
		}
	}
}

func TestInstallTwiceChangesNothingAndKeepsTheState(t *testing.T) {
	host := installed(t)
	if err := ApplySecurity(ctx, host, *standard()); err != nil {
		t.Fatal(err)
	}
	files := map[string]string{}
	for path, content := range host.files {
		files[path] = content
	}
	if err := Install(ctx, host); err != nil {
		t.Fatal(err)
	}
	for path, content := range host.files {
		if files[path] != content {
			t.Errorf("a second install changed %s", path)
		}
	}
	if len(host.files) != len(files) {
		t.Errorf("a second install wrote other files")
	}
}

func TestInstallRefusesAConfigurationThatFlushesBeforeChangingAnything(t *testing.T) {
	host := ubuntu()
	custom := packagedConfig + "# changed by the operator\n"
	host.files[systemConfig] = custom
	err := Install(ctx, host)
	if err == nil || !strings.Contains(err.Error(), "unsafe nftables policy in /etc/nftables.conf") {
		t.Fatalf("err = %v", err)
	}
	if host.files[systemConfig] != custom || len(host.files) != 2 || host.live != "" {
		t.Fatalf("changed the Server: %v", host.files)
	}

	// The packaged file back after Fastploy scoped it: a repair asks for a look instead of guessing.
	host = installed(t)
	host.files[systemConfig] = packagedConfig
	if err := Install(ctx, host); !errors.Is(err, errChangedSinceInstall) {
		t.Fatalf("err = %v", err)
	}
	if err := Install(ctx, &fakeHost{files: map[string]string{}, failing: map[string]bool{}}); err == nil ||
		!strings.Contains(err.Error(), "nftables is required") {
		t.Fatalf("without nftables: %v", err)
	}
}

func TestInstallStopsWhenTheCombinedConfigurationDoesNotLoad(t *testing.T) {
	host := ubuntu()
	host.failing["/usr/sbin/nft -c -f "+combinedFile] = true
	if err := Install(ctx, host); err == nil || !strings.Contains(err.Error(), "do not load together") {
		t.Fatalf("err = %v", err)
	}
	if _, wired := host.files[nftablesDropIn]; wired {
		t.Fatal("nftables.service was pointed at a configuration that does not load")
	}
}

func TestUninstallRemovesEverythingAndRestoresAnUnchangedConfiguration(t *testing.T) {
	host := installed(t)
	if err := ApplySecurity(ctx, host, *standard()); err != nil {
		t.Fatal(err)
	}
	if err := Uninstall(ctx, host); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(sortedKeys(host.files), []string{systemConfig, nft}) || host.files[systemConfig] != packagedConfig {
		t.Fatalf("left %v:\n%s", sortedKeys(host.files), host.files[systemConfig])
	}
	for _, command := range []string{"systemctl disable --now " + unitName, "/usr/sbin/nft destroy table inet fastploy",
		"systemctl daemon-reload"} {
		if !slices.Contains(host.ran, command) {
			t.Errorf("did not run %q", command)
		}
	}
	// Installing again after an uninstall scopes the packaged file again rather than refusing it as changed.
	if err := Install(ctx, host); err != nil {
		t.Fatal(err)
	}
}

func TestUninstallKeepsAnOperatorsEdit(t *testing.T) {
	host := installed(t)
	edited := host.files[systemConfig] + "# the operator's own table\n"
	host.files[systemConfig] = edited
	if err := Uninstall(ctx, host); err != nil {
		t.Fatal(err)
	}
	if host.files[systemConfig] != edited {
		t.Fatalf("restored over an edit:\n%s", host.files[systemConfig])
	}
	host.failing["/usr/sbin/nft destroy table inet fastploy"] = true
	if err := Uninstall(ctx, host); err == nil {
		t.Fatal("reported a table it could not delete as removed")
	}
}

func TestLoadSystemChecksThePolicyBeforeLoadingTheCombinedConfiguration(t *testing.T) {
	host := installed(t)
	if err := LoadSystem(ctx, host); err != nil || !slices.Equal(host.ran, []string{"/usr/sbin/nft -f " + combinedFile}) {
		t.Fatalf("err = %v, ran %q", err, host.ran)
	}
	host.ran = nil
	host.files[systemConfig] += "include \"/etc/nftables.d/*.nft\"\n"
	host.files["/etc/nftables.d/late.nft"] = "flush ruleset\n"
	err := LoadSystem(ctx, host)
	if err == nil || !strings.Contains(err.Error(), "unsafe nftables policy in /etc/nftables.d/late.nft") || len(host.ran) != 0 {
		t.Fatalf("err = %v, ran %q", err, host.ran)
	}
}

func sortedKeys(files map[string]string) []string {
	keys := make([]string, 0, len(files))
	for key := range files {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

// --apply-security and --fence are two processes the Agent may start at once; neither may lose the other's change.
// Each reads, changes and writes the state holding the lock, so the other cannot read it in between.
func TestConcurrentChangesKeepEachOther(t *testing.T) {
	host := installed(t)
	var wait sync.WaitGroup
	errs := make([]error, 2)
	wait.Add(2)
	go func() { defer wait.Done(); errs[0] = ApplySecurity(ctx, host, *standard()) }()
	go func() { defer wait.Done(); errs[1] = Fence(ctx, host) }()
	wait.Wait()
	if errs[0] != nil || errs[1] != nil {
		t.Fatal(errs)
	}
	state := host.state(t)
	if !state.Fenced || state.Security == nil {
		t.Fatalf("a concurrent change was lost: %+v", state)
	}
	if host.live != Render(state) {
		t.Fatalf("the live table is not the kept state's:\n%s", host.live)
	}
	if len(host.unlocked) > 0 {
		t.Fatalf("the state was changed without the lock: %v", host.unlocked)
	}
}

// The state is kept before its table loads, so a crash between the two boots the new state rather than losing a
// fence; a table that does not load puts the previous state back.
func TestTheStateIsKeptBeforeItsTableLoadsAndRolledBackIfItDoesNot(t *testing.T) {
	host := installed(t)
	if err := Fence(ctx, host); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(host.stateAtLoad, `"fenced":true`) {
		t.Fatalf("the table loaded before the state was kept: %s", host.stateAtLoad)
	}
	before := host.files[stateFile]
	host.failing["/usr/sbin/nft -f "+candidateFile] = true
	if err := ApplySecurity(ctx, host, *standard()); err == nil {
		t.Fatal("a table that did not load was reported as applied")
	}
	if host.files[stateFile] != before {
		t.Fatalf("the state was not rolled back: %s", host.files[stateFile])
	}
	// On a Server whose state was never kept, the failed state is not left behind.
	fresh := ubuntu()
	fresh.failing["/usr/sbin/nft -f "+candidateFile] = true
	if err := Fence(ctx, fresh); err == nil {
		t.Fatal("a table that did not load was reported as applied")
	}
	if _, kept := fresh.files[stateFile]; kept {
		t.Fatal("a state whose table never loaded was kept")
	}
}

func TestMain(m *testing.M) {
	directory, err := os.MkdirTemp("", "fastploy-firewall-")
	if err != nil {
		panic(err)
	}
	lockFile = directory + "/firewall.lock"
	code := m.Run()
	_ = os.RemoveAll(directory)
	os.Exit(code)
}

// `systemctl enable --now` starts fastploy-firewall.service, whose `boot firewall` takes the lock: install must not
// hold it then.
func TestInstallStartsTheUnitWithoutHoldingTheLock(t *testing.T) {
	host := ubuntu()
	host.onRun = map[string]func() error{"systemctl enable --now " + unitName: func() error {
		booted := make(chan error, 1)
		go func() { booted <- Boot(ctx, host) }()
		select {
		case err := <-booted:
			return err
		case <-time.After(2 * time.Second):
			return errors.New("boot firewall waited for the lock install holds")
		}
	}}
	if err := Install(ctx, host); err != nil {
		t.Fatal(err)
	}
}

func TestInstalledIsTrueOnlyAsInstallLeavesTheServer(t *testing.T) {
	host := ubuntu()
	if done, err := Installed(ctx, host); err != nil || done {
		t.Fatalf("a bare Server is installed: %v %v", done, err)
	}
	host = installed(t)
	host.outputs["systemctl is-enabled "+unitName] = "enabled\n"
	if done, err := Installed(ctx, host); err != nil || done {
		t.Fatalf("a firewall without the lockdown's rules is installed: %v %v", done, err)
	}
	host = protected(t)
	host.outputs["systemctl is-enabled "+unitName] = "enabled\n"
	if done, err := Installed(ctx, host); err != nil || !done {
		t.Fatalf("an installed Server is not: %v %v", done, err)
	}
	for name, change := range map[string]func(*fakeHost){
		"the drop-in edited": func(h *fakeHost) { h.files[nftablesDropIn] += "# edited\n" },
		"the unit disabled":  func(h *fakeHost) { h.outputs["systemctl is-enabled "+unitName] = "disabled\n" },
		"the table gone":     func(h *fakeHost) { h.live = "" },
		"no table file":      func(h *fakeHost) { delete(h.files, tableFile) },
	} {
		t.Run(name, func(t *testing.T) {
			host := protected(t)
			host.outputs["systemctl is-enabled "+unitName] = "enabled\n"
			change(host)
			if done, err := Installed(ctx, host); err != nil || done {
				t.Fatalf("installed with %s", name)
			}
		})
	}
}

// The mesh's network is kept with the rest of the state and loaded with the table; a fence and a new security state
// keep it, and it keeps them.
func TestSetNetworkKeepsTheRestOfTheStateAndLoadsTheTable(t *testing.T) {
	host := installed(t)
	if err := Fence(ctx, host); err != nil {
		t.Fatal(err)
	}
	network := Network{ContainerSubnet: "10.42.4.0/23", Forward: []v1.MeshForward{{From: "10.42.2.0/23", To: "10.42.6.0/23"}}}
	if err := SetNetworkFrom(ctx, host, strings.NewReader(`{"containerSubnet":"10.42.4.0/23","forward":[{"from":"10.42.2.0/23","to":"10.42.6.0/23"}]}`)); err != nil {
		t.Fatal(err)
	}
	if state := host.state(t); !state.Fenced || !reflect.DeepEqual(state.Network, network) {
		t.Fatalf("after setting the network: %+v", state)
	}
	if !strings.Contains(host.live, "snat ip to 10.42.4.1") || !strings.Contains(host.live, "10.42.2.0/23 . 10.42.6.0/23") {
		t.Fatalf("the live table has no network:\n%s", host.live)
	}
	if err := ApplySecurity(ctx, host, *standard()); err != nil {
		t.Fatal(err)
	}
	if got, err := NetworkOf(host); err != nil || !reflect.DeepEqual(got, network) {
		t.Fatalf("a new security state left the network %+v, %v", got, err)
	}
	if err := SetNetwork(ctx, host, Network{ContainerSubnet: "192.168.0.0/23"}); err == nil {
		t.Fatal("a subnet outside the container range was set")
	}
	if err := SetNetworkFrom(ctx, host, strings.NewReader(`{"subnet":"10.42.4.0/23"}`)); err == nil {
		t.Fatal("an unknown field was accepted")
	}
	if got, _ := NetworkOf(host); !reflect.DeepEqual(got, network) {
		t.Fatalf("a refused network changed the state: %+v", got)
	}
}
