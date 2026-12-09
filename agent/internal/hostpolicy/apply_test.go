package hostpolicy

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

type fakeInfo struct{}

func (fakeInfo) Name() string       { return "" }
func (fakeInfo) Size() int64        { return 0 }
func (fakeInfo) Mode() fs.FileMode  { return 0o644 }
func (fakeInfo) ModTime() time.Time { return time.Time{} }
func (fakeInfo) IsDir() bool        { return false }
func (fakeInfo) Sys() any           { return nil }

// fakeHost is a Server as files and the commands run on it.
type fakeHost struct {
	files   map[string]string
	outputs map[string]string
	failing map[string]bool
	ran     []string
}

func newHost(files map[string]string) *fakeHost {
	return &fakeHost{files: files, outputs: map[string]string{}, failing: map[string]bool{}}
}

func (h *fakeHost) ReadFile(path string) ([]byte, error) {
	content, ok := h.files[path]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return []byte(content), nil
}

func (h *fakeHost) Stat(path string) (fs.FileInfo, error) {
	if _, ok := h.files[path]; !ok {
		return nil, fs.ErrNotExist
	}
	return fakeInfo{}, nil
}

func (h *fakeHost) Glob(string) ([]string, error) { return nil, nil }

func (h *fakeHost) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	command := strings.TrimSpace(name + " " + strings.Join(args, " "))
	h.ran = append(h.ran, command)
	if h.failing[command] {
		return nil, errors.New("exit status 1")
	}
	return []byte(h.outputs[command]), nil
}

func (h *fakeHost) DiskUsedPercent(string) (int, error) { return 0, nil }

func (h *fakeHost) WriteFile(path string, content []byte, _ os.FileMode) error {
	h.files[path] = string(content)
	return nil
}

func (h *fakeHost) Remove(path string) error {
	delete(h.files, path)
	return nil
}

func (h *fakeHost) ranCommand(command string) bool {
	for _, ran := range h.ran {
		if ran == command {
			return true
		}
	}
	return false
}

const passwd = "root:x:0:0:root:/root:/bin/bash\ndeploy:x:1000:1000::/home/deploy:/bin/bash\n"

func serverWithKey() *fakeHost {
	return newHost(map[string]string{
		"/usr/sbin/sshd":             "",
		"/etc/passwd":                passwd,
		"/root/.ssh/authorized_keys": "ssh-ed25519 AAAA admin\n",
	})
}

var standard = Desired{
	Revision:          "rev-1",
	Lockdown:          LockdownStandard,
	TrustedInterfaces: []string{"wg0"},
	Rules: []Rule{
		{Protocol: "tcp", PortStart: 80, PortEnd: 80},
		{Protocol: "tcp", PortStart: 22, PortEnd: 22, Source: "198.51.100.7"},
		{Protocol: "udp", PortStart: 51821, PortEnd: 51821},
		{Protocol: "tcp", PortStart: 30000, PortEnd: 30010, Source: "2001:db8::/32"},
	},
}

func TestApplyStandardLocksDownSSHFirewallAndKernel(t *testing.T) {
	host := serverWithKey()

	result := Apply(context.Background(), host, standard, AccessFirewall)

	if result != (Result{Revision: "rev-1"}) {
		t.Fatalf("result = %+v", result)
	}
	if !strings.Contains(host.files[sshDropIn], "PasswordAuthentication no") ||
		!strings.Contains(host.files[sshDropIn], "PermitRootLogin prohibit-password") {
		t.Fatalf("ssh drop-in =\n%s", host.files[sshDropIn])
	}
	wantFirewall := `# Managed by Fastploy. Change these rules on the Compute's Security tab.
table inet fastploy_access {}
flush table inet fastploy_access
table inet fastploy_access {
	chain inbound {
		type filter hook prerouting priority -150; policy accept;
		fib daddr type != local accept
		iifname { "lo", "cni0", "flannel.1", "tailscale0", "wg0" } accept
		ct state established,related accept
		meta l4proto { icmp, ipv6-icmp } accept
		udp dport { 68, 546 } accept
		tcp dport 80 accept
		ip saddr 198.51.100.7/32 tcp dport 22 accept
		udp dport 51821 accept
		ip6 saddr 2001:db8::/32 tcp dport 30000-30010 accept
		counter drop
	}
}
`
	if host.files[firewallFile] != wantFirewall {
		t.Fatalf("firewall =\n%s", host.files[firewallFile])
	}
	if host.files[unitFile] != firewallUnitContent || !strings.Contains(host.files[sysctlFile], "net.ipv4.tcp_syncookies = 1") {
		t.Fatalf("unit or sysctl file missing")
	}
	wantCommands := []string{
		"mkdir -p -m 0755 /run/sshd",
		"sshd -t",
		"systemctl try-reload-or-restart ssh.service",
		"/usr/sbin/nft -c -f /etc/fastploy/access.nft",
		"/usr/sbin/nft -f /etc/fastploy/access.nft",
		"systemctl daemon-reload",
		"systemctl enable fastploy-access-firewall.service",
		"sysctl -p /etc/sysctl.d/60-fastploy-hardening.conf",
		"timedatectl set-ntp true",
	}
	if !reflect.DeepEqual(host.ran, wantCommands) {
		t.Fatalf("commands =\n%s", strings.Join(host.ran, "\n"))
	}
}

func TestApplyKeepsPasswordSignInWhileNoAccountHasAKey(t *testing.T) {
	host := newHost(map[string]string{"/usr/sbin/sshd": "", "/etc/passwd": passwd})

	result := Apply(context.Background(), host, standard, AccessFirewall)

	if !result.SSHPasswordKept || result.Error != "" {
		t.Fatalf("result = %+v", result)
	}
	if strings.Contains(host.files[sshDropIn], "PasswordAuthentication") {
		t.Fatalf("password sign-in turned off without a key:\n%s", host.files[sshDropIn])
	}
}

func TestApplyReportsEachFailedPartAndUndoesRefusedSSHSettings(t *testing.T) {
	host := serverWithKey()
	host.failing["sshd -t"] = true
	host.failing["/usr/sbin/nft -c -f /etc/fastploy/access.nft"] = true
	host.failing["sysctl -p /etc/sysctl.d/60-fastploy-hardening.conf"] = true

	result := Apply(context.Background(), host, standard, AccessFirewall)

	want := "SSH: OpenSSH refused the lockdown settings: exit status 1; firewall: firewall rules were refused: exit status 1; kernel settings: exit status 1"
	if result.Error != want {
		t.Fatalf("error = %s", result.Error)
	}
	if _, ok := host.files[sshDropIn]; ok {
		t.Fatal("refused SSH settings were left in place")
	}
	if host.ranCommand("/usr/sbin/nft -f /etc/fastploy/access.nft") {
		t.Fatal("refused firewall rules were loaded")
	}
}

func TestApplyStopsWhereAFirewallStepFails(t *testing.T) {
	for _, command := range []string{
		"/usr/sbin/nft -f /etc/fastploy/access.nft",
		"systemctl daemon-reload",
		"systemctl enable fastploy-access-firewall.service",
	} {
		host := serverWithKey()
		host.failing[command] = true
		if result := Apply(context.Background(), host, standard, AccessFirewall); !strings.HasPrefix(result.Error, "firewall: ") {
			t.Errorf("%s: error = %q", command, result.Error)
		}
	}
}

func TestStrictTurnsOpenSSHOffOnceAndStandardTurnsItBackOn(t *testing.T) {
	host := serverWithKey()
	host.outputs["systemctl is-enabled ssh.socket"] = "enabled\n"
	host.outputs["systemctl is-enabled ssh.service"] = "disabled\n"
	strict := standard
	strict.Lockdown = LockdownStrict

	if result := Apply(context.Background(), host, strict, AccessFirewall); result.Error != "" {
		t.Fatal(result.Error)
	}
	if host.files[sshDisabledMarker] != "ssh.socket" ||
		!host.ranCommand("systemctl disable --now ssh.socket ssh.service") ||
		!host.ranCommand("systemctl mask ssh.socket ssh.service") {
		t.Fatalf("strict did not turn OpenSSH off: %v", host.ran)
	}
	host.ran = nil
	Apply(context.Background(), host, strict, AccessFirewall)
	if host.ranCommand("systemctl disable --now ssh.socket ssh.service") {
		t.Fatal("strict disabled OpenSSH a second time and would record it as never enabled")
	}

	host.ran = nil
	if result := Apply(context.Background(), host, standard, AccessFirewall); result.Error != "" {
		t.Fatal(result.Error)
	}
	if !host.ranCommand("systemctl unmask ssh.socket ssh.service") ||
		!host.ranCommand("systemctl enable --now ssh.socket") ||
		host.ranCommand("systemctl enable --now ssh.service") {
		t.Fatalf("standard did not restore OpenSSH as it was: %v", host.ran)
	}
	if _, ok := host.files[sshDisabledMarker]; ok {
		t.Fatal("marker left behind")
	}
}

func TestStrictReportsAFailedStop(t *testing.T) {
	host := serverWithKey()
	host.failing["systemctl disable --now ssh.socket ssh.service"] = true
	strict := standard
	strict.Lockdown = LockdownStrict
	if result := Apply(context.Background(), host, strict, AccessFirewall); !strings.HasPrefix(result.Error, "SSH: ") {
		t.Fatalf("error = %q", result.Error)
	}
}

func TestOffRemovesEverythingTheLockdownAdded(t *testing.T) {
	host := serverWithKey()
	host.outputs["systemctl is-enabled ssh.socket"] = "enabled"
	strict := standard
	strict.Lockdown = LockdownStrict
	Apply(context.Background(), host, strict, AccessFirewall)
	host.ran = nil

	result := Apply(context.Background(), host, Desired{Revision: "rev-2", Lockdown: LockdownOff}, AccessFirewall)

	if result.Error != "" {
		t.Fatal(result.Error)
	}
	for _, path := range []string{sshDropIn, sshDisabledMarker, firewallFile, unitFile, sysctlFile} {
		if _, ok := host.files[path]; ok {
			t.Errorf("%s left behind", path)
		}
	}
	for _, command := range []string{
		"systemctl enable --now ssh.socket",
		"systemctl disable fastploy-access-firewall.service",
		"/usr/sbin/nft delete table inet fastploy_access",
	} {
		if !host.ranCommand(command) {
			t.Errorf("did not run %q: %v", command, host.ran)
		}
	}
	if host.ranCommand("timedatectl set-ntp true") {
		t.Error("off still manages time sync")
	}

	host.ran = nil
	Apply(context.Background(), host, Desired{Revision: "rev-3", Lockdown: LockdownOff}, AccessFirewall)
	if host.ranCommand("systemctl disable fastploy-access-firewall.service") {
		t.Fatal("removed a firewall that was not there")
	}
}

func TestApplySkipsSSHOnAServerWithoutOpenSSH(t *testing.T) {
	host := newHost(map[string]string{"/etc/passwd": passwd})
	if result := Apply(context.Background(), host, standard, AccessFirewall); result.Error != "" || result.SSHPasswordKept {
		t.Fatalf("result = %+v", result)
	}
	if _, ok := host.files[sshDropIn]; ok || host.ranCommand("sshd -t") {
		t.Fatal("configured an OpenSSH that is not installed")
	}
}

func TestApplyNeedsTheAccountList(t *testing.T) {
	host := newHost(map[string]string{"/usr/sbin/sshd": ""})
	if result := Apply(context.Background(), host, standard, AccessFirewall); !strings.HasPrefix(result.Error, "SSH: ") {
		t.Fatalf("error = %q", result.Error)
	}
}

func TestValidateRefusesAnythingItWouldNotRenderSafely(t *testing.T) {
	valid := standard
	if err := valid.Validate(); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(*Desired){
		"no revision":      func(d *Desired) { d.Revision = "" },
		"long revision":    func(d *Desired) { d.Revision = strings.Repeat("r", 129) },
		"unknown lockdown": func(d *Desired) { d.Lockdown = "PARANOID" },
		"bad interface":    func(d *Desired) { d.TrustedInterfaces = []string{`eth0" accept; drop`} },
		"too many rules":   func(d *Desired) { d.Rules = make([]Rule, maxRules+1) },
		"bad protocol":     func(d *Desired) { d.Rules = []Rule{{Protocol: "icmp", PortStart: 1, PortEnd: 1}} },
		"port zero":        func(d *Desired) { d.Rules = []Rule{{Protocol: "tcp", PortStart: 0, PortEnd: 1}} },
		"port too high":    func(d *Desired) { d.Rules = []Rule{{Protocol: "tcp", PortStart: 1, PortEnd: 65536}} },
		"reversed range":   func(d *Desired) { d.Rules = []Rule{{Protocol: "tcp", PortStart: 9, PortEnd: 8}} },
		"bad source": func(d *Desired) {
			d.Rules = []Rule{{Protocol: "tcp", PortStart: 1, PortEnd: 1, Source: "1.2.3.4; drop"}}
		},
	}
	for name, change := range cases {
		desired := standard
		desired.Rules = append([]Rule{}, standard.Rules...)
		change(&desired)
		if err := desired.Validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
		host := serverWithKey()
		if result := Apply(context.Background(), host, desired, AccessFirewall); result.Error == "" || len(host.ran) != 0 {
			t.Errorf("%s: applied %v", name, host.ran)
		}
	}
}

func TestSystemHostWritesAtomicallyAndRemovesQuietly(t *testing.T) {
	host := SystemHost()
	path := filepath.Join(t.TempDir(), "nested", "file.conf")
	if err := host.WriteFile(path, []byte("one"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := host.WriteFile(path, []byte("two"), 0o600); err != nil {
		t.Fatal(err)
	}
	content, err := os.ReadFile(path)
	if err != nil || string(content) != "two" {
		t.Fatalf("content = %q, %v", content, err)
	}
	if err := host.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := host.Remove(path); err != nil {
		t.Fatalf("removing a missing file: %v", err)
	}
	if err := host.WriteFile(path, []byte("three"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := host.WriteFile(filepath.Join(path, "below-a-file"), nil, 0o600); err == nil {
		t.Fatal("wrote below a file as if it were a directory")
	}
}

// A file the lockdown or the firewall keeps must survive a crash: its content reaches the disk before it replaces the
// old one, and the rename before WriteFile returns.
func TestSystemHostSyncsTheFileThenItsDirectory(t *testing.T) {
	synced := []string{}
	original := syncFile
	syncFile = func(file *os.File) error {
		synced = append(synced, file.Name())
		return file.Sync()
	}
	t.Cleanup(func() { syncFile = original })
	path := filepath.Join(t.TempDir(), "firewall.json")
	if err := SystemHost().WriteFile(path, []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	want := []string{path + ".fastploy-new", filepath.Dir(path)}
	if !reflect.DeepEqual(synced, want) {
		t.Fatalf("synced %q, want %q", synced, want)
	}
	syncFile = func(*os.File) error { return errors.New("disk gone") }
	if err := SystemHost().WriteFile(path, []byte("{}"), 0o600); err == nil {
		t.Fatal("a file that was not synced was reported as written")
	}
}

func TestAutomaticUpdatesAreTurnedOnOrOffOnlyWhenAsked(t *testing.T) {
	on, off := true, false
	desired := Desired{Revision: "rev-1", Lockdown: LockdownOff}

	host := serverWithKey()
	Apply(context.Background(), host, desired, AccessFirewall)
	if _, ok := host.files[UpdatesFile]; ok || host.ranCommand("dpkg-query -W -f=${Status} unattended-upgrades") {
		t.Fatal("managed automatic updates without being asked")
	}

	desired.AutomaticUpdates = &on
	if result := Apply(context.Background(), host, desired, AccessFirewall); result.Error != "" {
		t.Fatal(result.Error)
	}
	if !host.ranCommand("apt-get install -y -q -o DPkg::Lock::Timeout=600 unattended-upgrades") {
		t.Fatalf("did not install unattended-upgrades: %v", host.ran)
	}
	if !strings.Contains(host.files[UpdatesFile], `APT::Periodic::Unattended-Upgrade "1";`) ||
		!strings.Contains(host.files[UpdatesFile], `Unattended-Upgrade::Automatic-Reboot "false";`) {
		t.Fatalf("updates file =\n%s", host.files[UpdatesFile])
	}

	host.ran = nil
	host.outputs["dpkg-query -W -f=${Status} unattended-upgrades"] = "install ok installed"
	Apply(context.Background(), host, desired, AccessFirewall)
	if host.ranCommand("apt-get install -y -q -o DPkg::Lock::Timeout=600 unattended-upgrades") {
		t.Fatal("installed unattended-upgrades again")
	}

	desired.AutomaticUpdates = &off
	Apply(context.Background(), host, desired, AccessFirewall)
	if !strings.Contains(host.files[UpdatesFile], `APT::Periodic::Update-Package-Lists "0";`) {
		t.Fatalf("updates file =\n%s", host.files[UpdatesFile])
	}
}

func TestAutomaticUpdatesReportAFailedInstall(t *testing.T) {
	on := true
	host := serverWithKey()
	host.failing["apt-get install -y -q -o DPkg::Lock::Timeout=600 unattended-upgrades"] = true
	result := Apply(context.Background(), host, Desired{Revision: "rev-1", Lockdown: LockdownOff, AutomaticUpdates: &on}, AccessFirewall)
	if result.Error != "automatic updates: exit status 1" {
		t.Fatalf("error = %q", result.Error)
	}
	if _, ok := host.files[UpdatesFile]; ok {
		t.Fatal("turned updates on without the package")
	}
}
