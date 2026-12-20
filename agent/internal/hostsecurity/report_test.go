package hostsecurity

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

type fakeInfo struct {
	mode    fs.FileMode
	modTime time.Time
	size    int64
}

func (f fakeInfo) Name() string       { return "" }
func (f fakeInfo) Size() int64        { return f.size }
func (f fakeInfo) Mode() fs.FileMode  { return f.mode }
func (f fakeInfo) ModTime() time.Time { return f.modTime }
func (f fakeInfo) IsDir() bool        { return false }
func (f fakeInfo) Sys() any           { return nil }

type fakeHost struct {
	files    map[string]string
	stats    map[string]fakeInfo
	globs    map[string][]string
	commands map[string]string
	failing  map[string]bool
	ran      []string
	disk     int
}

func (h *fakeHost) ReadFile(path string) ([]byte, error) {
	content, ok := h.files[path]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return []byte(content), nil
}

func (h *fakeHost) Stat(path string) (fs.FileInfo, error) {
	info, ok := h.stats[path]
	if !ok {
		return nil, fs.ErrNotExist
	}
	return info, nil
}

func (h *fakeHost) Glob(pattern string) ([]string, error) { return h.globs[pattern], nil }

func (h *fakeHost) Run(_ context.Context, name string, args ...string) ([]byte, error) {
	command := strings.TrimSpace(name + " " + strings.Join(args, " "))
	h.ran = append(h.ran, command)
	if h.failing[command] {
		return []byte(h.commands[command]), errors.New("exit status 1")
	}
	output, ok := h.commands[command]
	if !ok {
		return nil, errors.New(name + ": not found")
	}
	return []byte(output), nil
}

func (h *fakeHost) DiskUsedPercent(string) (int, error) {
	if h.disk < 0 {
		return 0, errors.New("statfs failed")
	}
	return h.disk, nil
}

func fixture(t *testing.T, name string) string {
	t.Helper()
	content, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

var (
	refreshed = time.Date(2026, 9, 25, 4, 0, 0, 0, time.UTC)
	restarted = time.Date(2026, 9, 20, 6, 30, 0, 0, time.UTC)
)

// ubuntuServer is a Ubuntu 26.04 Compute Server with the outputs recorded on production.
func ubuntuServer(t *testing.T) *fakeHost {
	host := &fakeHost{
		files: map[string]string{
			"/etc/os-release":                   fixture(t, "os-release"),
			"/proc/sys/kernel/osrelease":        "7.0.0-34-generic\n",
			"/proc/sys/kernel/random/boot_id":   "1a2698aa-8737-4841-b7b2-e44618c3964e\n",
			"/proc/uptime":                      "5321.42 10512.10\n",
			"/etc/passwd":                       fixture(t, "passwd"),
			"/etc/shadow":                       fixture(t, "shadow"),
			"/etc/group":                        fixture(t, "group"),
			"/root/.ssh/authorized_keys":        "# managed\nssh-ed25519 AAAA one\n\nssh-rsa AAAA two\n",
			"/home/deploy/.ssh/authorized_keys": "ssh-ed25519 AAAA deploy\n",
			"/var/run/reboot-required.pkgs":     "linux-image-7.0.0-35-generic\nlibc6\nlinux-image-7.0.0-35-generic\n",
			"/var/log/wtmp":                     "",
		},
		stats: map[string]fakeInfo{
			"/usr/sbin/sshd":                 {mode: 0o755},
			"/etc/passwd":                    {mode: 0o644},
			"/etc/shadow":                    {mode: 0o640},
			"/etc/group":                     {mode: 0o644},
			"/var/run/reboot-required":       {modTime: restarted},
			"/var/lib/apt/lists/a_InRelease": {modTime: refreshed.Add(-time.Hour)},
			"/var/lib/apt/lists/b_InRelease": {modTime: refreshed},
			"/var/lib/apt/periodic/unattended-upgrades-stamp": {modTime: refreshed},
		},
		globs: map[string][]string{
			"/boot/vmlinuz-*":             {"/boot/vmlinuz-6.8.0-45-generic", "/boot/vmlinuz-7.0.0-35-generic", "/boot/vmlinuz-7.0.0-34-generic"},
			"/var/lib/apt/lists/*Release": {"/var/lib/apt/lists/a_InRelease", "/var/lib/apt/lists/b_InRelease", "/var/lib/apt/lists/gone_Release"},
		},
		commands: map[string]string{
			"apt-get -s -o Debug::NoLocking=1 upgrade --with-new-pkgs": fixture(t, "apt-simulate.txt"),
			"dpkg-query -W -f=${Status} unattended-upgrades":           "install ok installed",
			"apt-config dump": fixture(t, "apt-config.txt"),
			"systemctl is-active ssh.socket ssh.service sshd.service": "active\ninactive\ninactive\n",
			"mkdir -p -m 0755 /run/sshd":                              "",
			"sshd -T":                                                 fixture(t, "sshd-T.txt"),
			"ss -H -l -n -p -t -u":                                    fixture(t, "ss.txt"),
			"ufw status":                                              "Status: inactive\n",
			"nft list tables":                                         fixture(t, "nft-tables.txt"),
			"timedatectl show -p NTPSynchronized --value":             "yes\n",
			"systemctl list-units --state=failed --no-legend --plain": "rpc-statd.service loaded failed failed NFS status monitor\n",
		},
		failing: map[string]bool{"systemctl is-active ssh.socket ssh.service sshd.service": true},
		disk:    42,
	}
	for _, name := range HardeningSysctls {
		host.files["/proc/sys/"+strings.ReplaceAll(name, ".", "/")] = "0\n"
	}
	return host
}

func TestCollectReadsEveryPartOfARealServer(t *testing.T) {
	now := time.Date(2026, 9, 25, 9, 0, 0, 0, time.FixedZone("EDT", -4*3600))
	report := Collect(context.Background(), ubuntuServer(t), now)

	if len(report.Errors) != 0 {
		t.Fatalf("unexpected errors: %v", report.Errors)
	}
	if report.SchemaVersion != 1 || !report.CollectedAt.Equal(now) || report.CollectedAt.Location() != time.UTC {
		t.Fatalf("header = %d %v", report.SchemaVersion, report.CollectedAt)
	}
	if report.OS != (OS{ID: "ubuntu", VersionID: "26.04", PrettyName: "Ubuntu 26.04.1 LTS", Codename: "resolute"}) {
		t.Fatalf("os = %+v", report.OS)
	}
	if report.Kernel.Running != "7.0.0-34-generic" || report.Kernel.NewestInstalled != "7.0.0-35-generic" ||
		strings.Join(report.Kernel.Installed, ",") != "7.0.0-35-generic,7.0.0-34-generic,6.8.0-45-generic" {
		t.Fatalf("kernel = %+v", report.Kernel)
	}
	if report.BootID != "1a2698aa-8737-4841-b7b2-e44618c3964e" || report.UptimeSeconds != 5321 {
		t.Fatalf("boot = %q %d", report.BootID, report.UptimeSeconds)
	}
	wantUpdates := Updates{
		SecurityCount:    2,
		OtherCount:       1,
		SecurityPackages: []string{"libc6", "openssl"},
		OtherPackages:    []string{"motd-news-config"},
		ListsRefreshedAt: &refreshed,
	}
	if !reflect.DeepEqual(report.Updates, wantUpdates) {
		t.Fatalf("updates = %+v", report.Updates)
	}
	if !report.AutomaticUpdates.Installed || !report.AutomaticUpdates.Enabled || !report.AutomaticUpdates.LastRunAt.Equal(refreshed) {
		t.Fatalf("automatic updates = %+v", report.AutomaticUpdates)
	}
	wantRestart := RestartRequired{Required: true, Since: &restarted, Packages: []string{"libc6", "linux-image-7.0.0-35-generic"}}
	if !reflect.DeepEqual(report.RestartRequired, wantRestart) {
		t.Fatalf("restart = %+v", report.RestartRequired)
	}
	wantSSH := SSH{
		Installed: true, Active: true, PasswordAuthentication: "yes", KbdInteractiveAuthentication: "no",
		PermitRootLogin: "yes", PermitEmptyPasswords: "no", PubkeyAuthentication: "yes", Ports: []int{22},
	}
	if !reflect.DeepEqual(report.SSH, wantSSH) {
		t.Fatalf("ssh = %+v", report.SSH)
	}
	wantAccounts := Accounts{
		ExtraRootAccounts:     []string{"toor"},
		EmptyPasswordAccounts: []string{"backup", "guest"},
		PasswordAccounts:      []string{"root", "deploy"},
		KeyAccounts:           []KeyAccount{{Name: "root", Keys: 2}, {Name: "deploy", Keys: 1}},
		Administrators:        []string{"deploy", "guest"},
	}
	if !reflect.DeepEqual(report.Accounts, wantAccounts) {
		t.Fatalf("accounts = %+v", report.Accounts)
	}
	if !reflect.DeepEqual(report.Firewall, Firewall{NftablesTables: []string{"inet fastploy", "ip nat", "ip filter"}}) {
		t.Fatalf("firewall = %+v", report.Firewall)
	}
	if len(report.Sysctl) != len(HardeningSysctls) || report.Sysctl["kernel.randomize_va_space"] != "0" {
		t.Fatalf("sysctl = %v", report.Sysctl)
	}
	if !reflect.DeepEqual(report.FileModes, map[string]string{"/etc/passwd": "0644", "/etc/shadow": "0640", "/etc/group": "0644"}) {
		t.Fatalf("file modes = %v", report.FileModes)
	}
	if report.TimeSynchronized == nil || !*report.TimeSynchronized || *report.RootDiskUsedPercent != 42 {
		t.Fatalf("time %v disk %v", report.TimeSynchronized, report.RootDiskUsedPercent)
	}
	if !reflect.DeepEqual(report.FailedUnits, []string{"rpc-statd.service"}) {
		t.Fatalf("failed units = %v", report.FailedUnits)
	}
}

func TestParseListeningClassifiesEveryAddressOnce(t *testing.T) {
	listeners := parseListening([]byte(fixture(t, "ss.txt")))
	byKey := map[string]Listener{}
	for _, listener := range listeners {
		byKey[listener.Protocol+" "+listener.Address+" "+strconv.Itoa(listener.Port)] = listener
	}
	cases := map[string]Listener{
		"udp 0.0.0.0 111":         {Protocol: "udp", Address: "0.0.0.0", Port: 111, Processes: []string{"rpcbind", "systemd"}, Scope: "public"},
		"udp 127.0.0.53 53":       {Protocol: "udp", Address: "127.0.0.53", Port: 53, Processes: []string{"systemd-resolve"}, Scope: "local"},
		"udp 10.206.140.1 53":     {Protocol: "udp", Address: "10.206.140.1", Port: 53, Processes: []string{"dnsmasq"}, Scope: "private"},
		"udp 0.0.0.0 8472":        {Protocol: "udp", Address: "0.0.0.0", Port: 8472, Processes: []string{}, Scope: "public"},
		"udp :: 111":              {Protocol: "udp", Address: "::", Port: 111, Processes: []string{"rpcbind", "systemd"}, Scope: "public"},
		"udp ::1 323":             {Protocol: "udp", Address: "::1", Port: 323, Processes: []string{"chronyd"}, Scope: "local"},
		"udp * 68":                {Protocol: "udp", Address: "*", Port: 68, Processes: []string{"systemd-network"}, Scope: "public"},
		"tcp 100.110.69.34 50588": {Protocol: "tcp", Address: "100.110.69.34", Port: 50588, Processes: []string{"tailscaled"}, Scope: "private"},
		"tcp 0.0.0.0 22":          {Protocol: "tcp", Address: "0.0.0.0", Port: 22, Processes: []string{"sshd"}, Scope: "public"},
	}
	for key, want := range cases {
		if got, ok := byKey[key]; !ok || !reflect.DeepEqual(got, want) {
			t.Errorf("%s = %+v, want %+v", key, got, want)
		}
	}
	if len(listeners) != 18 {
		t.Fatalf("listeners = %d, want 18 (the duplicate 0.0.0.0:22 counted once)", len(listeners))
	}
}

func TestSplitAddressRejectsMalformedValues(t *testing.T) {
	for _, value := range []string{"", ":22", "0.0.0.0:ssh", "nocolon"} {
		if _, _, ok := splitAddress(value); ok {
			t.Errorf("splitAddress(%q) accepted", value)
		}
	}
	if scope("not-an-address") != "public" || scope("203.0.113.9") != "public" || scope("fe80::1") != "private" {
		t.Fatal("scope misclassified an address")
	}
}

func TestCollectRecordsEachUnreadablePartAndKeepsTheRest(t *testing.T) {
	host := &fakeHost{files: map[string]string{}, stats: map[string]fakeInfo{}, globs: map[string][]string{}, commands: map[string]string{}, disk: -1}
	report := Collect(context.Background(), host, refreshed)

	want := []string{
		"os: file does not exist",
		"kernel: file does not exist",
		"boot: file does not exist",
		"updates: apt-get: not found",
		"automatic updates: apt-config: not found",
		"accounts: file does not exist",
		"listening sockets: ss: not found",
		"firewall: nft: not found",
		"kernel settings: unreadable: " + strings.Join(HardeningSysctls, ", "),
		"time sync: timedatectl: not found",
		"disk: statfs failed",
		"failed services: systemctl: not found",
		"sign-ins: neither wtmp nor the journal could be read: journalctl: not found",
		"ssh keys: file does not exist",
	}
	if !reflect.DeepEqual(report.Errors, want) {
		t.Fatalf("errors =\n%s", strings.Join(report.Errors, "\n"))
	}
	if report.SSH.Installed || report.RestartRequired.Required || report.AutomaticUpdates.Installed {
		t.Fatalf("absent parts reported present: %+v %+v", report.SSH, report.RestartRequired)
	}
	if report.Listening == nil || report.Updates.SecurityPackages == nil || report.Accounts.KeyAccounts == nil {
		t.Fatal("lists must encode as [] rather than null")
	}
}

func TestSSHInstalledButUnreadableReportsTheError(t *testing.T) {
	host := ubuntuServer(t)
	host.failing["sshd -T"] = true
	host.commands["systemctl is-active ssh.socket ssh.service sshd.service"] = "inactive\ninactive\ninactive\n"
	report := Collect(context.Background(), host, refreshed)

	if !report.SSH.Installed || report.SSH.Active || report.SSH.PasswordAuthentication != "" {
		t.Fatalf("ssh = %+v", report.SSH)
	}
	if len(report.Errors) != 1 || !strings.HasPrefix(report.Errors[0], "ssh: ") {
		t.Fatalf("errors = %v", report.Errors)
	}
}

func TestAutomaticUpdatesNeedThePackageAndBothIntervals(t *testing.T) {
	for name, change := range map[string]func(*fakeHost){
		"package missing": func(h *fakeHost) {
			h.commands["dpkg-query -W -f=${Status} unattended-upgrades"] = "deinstall ok config-files"
		},
		"upgrades off": func(h *fakeHost) {
			h.commands["apt-config dump"] = "APT::Periodic::Update-Package-Lists \"1\";\nAPT::Periodic::Unattended-Upgrade \"0\";\n"
		},
		"lists off": func(h *fakeHost) {
			h.commands["apt-config dump"] = "APT::Periodic::Unattended-Upgrade \"1\";\nnovalue\n"
		},
	} {
		host := ubuntuServer(t)
		change(host)
		if Collect(context.Background(), host, refreshed).AutomaticUpdates.Enabled {
			t.Errorf("%s: automatic updates reported enabled", name)
		}
	}
}

func TestPackageListsAreCapped(t *testing.T) {
	lines := strings.Repeat("Inst pkg [1] (2 Ubuntu:26.04/resolute-security [amd64])\n", packageListLimit+5)
	security, _ := parseSimulatedUpgrade([]byte(lines))
	if len(security) != packageListLimit+5 || len(limit(security)) != packageListLimit {
		t.Fatalf("security = %d, limited = %d", len(security), len(limit(security)))
	}
}

func TestUfwActiveIsRead(t *testing.T) {
	host := ubuntuServer(t)
	host.commands["ufw status"] = "Status: active\n\nTo Action From\n"
	if !Collect(context.Background(), host, refreshed).Firewall.UfwActive {
		t.Fatal("ufw reported inactive")
	}
}

func TestCompareVersionsOrdersKernelReleases(t *testing.T) {
	cases := []struct {
		left, right string
		sign        int
	}{
		{"7.0.0-35-generic", "7.0.0-34-generic", 1},
		{"6.8.0-45-generic", "7.0.0-1-generic", -1},
		{"6.8.0-45", "6.8.0-45-1", -1},
		{"6.8.0", "6.8.0", 0},
	}
	for _, c := range cases {
		got := compareVersions(c.left, c.right)
		if (got > 0) != (c.sign > 0) || (got < 0) != (c.sign < 0) {
			t.Errorf("compareVersions(%q, %q) = %d", c.left, c.right, got)
		}
	}
}

// A 96 GiB root with a 66 GiB loop file and 20 GiB beside it reads 90% full to df, and 66% without the loop file.
func TestUsedPercentLeavesOutTheLoopFile(t *testing.T) {
	cases := []struct {
		total, available, loop uint64
		want                   int
	}{
		{96, 10, 0, 89},
		{96, 10, 66, 66},
		{100, 100, 0, 0},
		{100, 0, 100, 0},
		{100, 150, 0, 0},
	}
	for _, c := range cases {
		if got := usedPercent(c.total, c.available, c.loop); got != c.want {
			t.Errorf("usedPercent(%d, %d, %d) = %d, want %d", c.total, c.available, c.loop, got, c.want)
		}
	}
}
