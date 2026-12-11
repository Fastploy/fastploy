package hostsecurity

import (
	"context"
	"encoding/binary"
	"errors"
	"io/fs"
	"reflect"
	"strings"
	"testing"
	"time"
)

const (
	edKey        = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
	edPrint      = "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU"
	journalQuery = "journalctl --no-pager --quiet --output=json --output-fields=MESSAGE,SYSLOG_IDENTIFIER --since=-30d --lines=1000 --identifier=sshd --identifier=sshd-session --identifier=tailscaled --grep=Accepted |handling new SSH connection"
)

var signInNow = time.Date(2026, 9, 25, 9, 0, 0, 0, time.UTC)

// utmpRecord builds one wtmp record as glibc writes it on amd64 and arm64.
func utmpRecord(kind uint16, line, user, host string, at time.Time) []byte {
	record := make([]byte, utmpSize)
	binary.LittleEndian.PutUint16(record[0:2], kind)
	copy(record[8:40], line)
	copy(record[44:76], user)
	copy(record[76:332], host)
	binary.LittleEndian.PutUint32(record[340:344], uint32(at.Unix()))
	return record
}

func TestParseAuthorizedKeyReadsOptionsCommentsAndCertificates(t *testing.T) {
	cases := map[string]AuthorizedKey{
		"ssh-ed25519 " + edKey + " alice@laptop":     {Type: "ssh-ed25519", Fingerprint: edPrint, Comment: "alice@laptop"},
		"ssh-ed25519 " + edKey + "\r":                {Type: "ssh-ed25519", Fingerprint: edPrint},
		"  ssh-ed25519 " + edKey + " two words here": {Type: "ssh-ed25519", Fingerprint: edPrint, Comment: "two words here"},
		`from="10.0.0.0/8,192.168.1.1",command="echo \"hi there\"" ssh-ed25519 ` + edKey + " ci": {
			Type: "ssh-ed25519", Fingerprint: edPrint, Comment: "ci", Options: `from="10.0.0.0/8,192.168.1.1",command="echo \"hi there\""`,
		},
		"no-pty ssh-ed25519-cert-v01@openssh.com " + edKey: {Type: "ssh-ed25519-cert-v01@openssh.com", Fingerprint: edPrint, Options: "no-pty"},
	}
	for line, want := range cases {
		if got, ok := ParseAuthorizedKey(line); !ok || got != want {
			t.Errorf("ParseAuthorizedKey(%q) = %+v %v, want %+v", line, got, ok, want)
		}
	}
	for _, line := range []string{"", "   ", "# ssh-ed25519 " + edKey, "ssh-ed25519", "ssh-ed25519 !!notbase64", "garbage line", `command="unterminated ssh-ed25519 ` + edKey} {
		if _, ok := ParseAuthorizedKey(line); ok {
			t.Errorf("ParseAuthorizedKey(%q) accepted", line)
		}
	}
	options := `from="10.0.0.0/8,192.168.1.1",command="echo \"hi, there\"",no-pty`
	if option(options, "from") != "10.0.0.0/8,192.168.1.1" || option(options, "command") != `echo "hi, there"` || option(options, "environment") != "" {
		t.Fatalf("options = %q %q", option(options, "from"), option(options, "command"))
	}
}

func TestAuthorizedKeyFilesFollowSshdSettings(t *testing.T) {
	got := AuthorizedKeyFiles([]string{".ssh/authorized_keys", "/etc/ssh/keys/%u", "%h/.ssh/../keys/%U%%", "none"}, "deploy", "1000", "/home/deploy")
	want := []string{"/home/deploy/.ssh/authorized_keys", "/etc/ssh/keys/deploy", "/home/deploy/keys/1000%"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("files = %v", got)
	}
	if got := AuthorizedKeyFiles([]string{".ssh/authorized_keys", "/etc/ssh/keys/%u"}, "nohome", "1001", ""); !reflect.DeepEqual(got, []string{"/etc/ssh/keys/nohome"}) {
		t.Fatalf("an account without a home = %v", got)
	}
	host := ubuntuServer(t)
	host.commands["sshd -T"] = "port 22\nauthorizedkeysfile /etc/ssh/keys/%u .ssh/authorized_keys\n"
	if got := AuthorizedKeysPatterns(context.Background(), host); !reflect.DeepEqual(got, []string{"/etc/ssh/keys/%u", ".ssh/authorized_keys"}) {
		t.Fatalf("patterns = %v", got)
	}
	host.commands["sshd -T"] = "port 22\n"
	if got := AuthorizedKeysPatterns(context.Background(), host); !reflect.DeepEqual(got, defaultAuthorizedKeysFiles) {
		t.Fatalf("patterns without the setting = %v", got)
	}
	delete(host.commands, "sshd -T")
	if got := AuthorizedKeysPatterns(context.Background(), host); !reflect.DeepEqual(got, defaultAuthorizedKeysFiles) {
		t.Fatalf("patterns without OpenSSH = %v", got)
	}
}

func TestCollectSSHKeysListsEveryAccountsKeysAndLeavesMalformedLinesOut(t *testing.T) {
	host := ubuntuServer(t)
	host.commands["sshd -T"] += "authorizedkeysfile .ssh/authorized_keys %h/.ssh/authorized_keys /etc/ssh/keys/%u\n"
	host.files["/root/.ssh/authorized_keys"] = "# managed by cloud-init\r\n" +
		`from="203.0.113.0/24",command="/usr/bin/backup" ssh-ed25519 ` + edKey + " backup@ci\r\n" +
		"not a key at all\r\n\r\nssh-rsa AAAA root@old\r\n"
	host.files["/etc/ssh/keys/deploy"] = "ssh-ed25519 " + edKey + " " + strings.Repeat("x", 300) + "\n"
	// The daemon account cannot sign in: its keys are not listed.
	host.files["/usr/sbin/.ssh/authorized_keys"] = "ssh-ed25519 " + edKey + " daemon\n"
	report := Report{}

	if err := collectSSHKeys(context.Background(), host, &report); err != nil {
		t.Fatal(err)
	}
	keys := report.SSHKeys.Keys
	if len(keys) != 4 || report.SSHKeys.MalformedLines != 1 || report.SSHKeys.Truncated {
		t.Fatalf("keys = %+v, malformed = %d", keys, report.SSHKeys.MalformedLines)
	}
	backup := SSHKey{
		Account: "root", Type: "ssh-ed25519", Fingerprint: edPrint, Comment: "backup@ci", From: "203.0.113.0/24",
		Command: "/usr/bin/backup", Options: `from="203.0.113.0/24",command="/usr/bin/backup"`, File: "/root/.ssh/authorized_keys",
	}
	if keys[0] != backup || keys[1].Comment != "root@old" || keys[1].Type != "ssh-rsa" {
		t.Fatalf("root keys = %+v", keys[:2])
	}
	if keys[2].Account != "deploy" || keys[2].File != "/home/deploy/.ssh/authorized_keys" || keys[3].File != "/etc/ssh/keys/deploy" {
		t.Fatalf("deploy keys = %+v", keys[2:])
	}
	if len(keys[3].Comment) > fieldLimit || !strings.HasSuffix(keys[3].Comment, "…") {
		t.Fatalf("long comment = %d bytes", len(keys[3].Comment))
	}
}

func TestCollectSSHKeysCapsAServerWithVeryManyKeys(t *testing.T) {
	host := ubuntuServer(t)
	host.files["/root/.ssh/authorized_keys"] = strings.Repeat("ssh-ed25519 "+edKey+" k\n", sshKeyLimit+20)
	report := Report{}
	if err := collectSSHKeys(context.Background(), host, &report); err != nil {
		t.Fatal(err)
	}
	if len(report.SSHKeys.Keys) != sshKeyLimit || !report.SSHKeys.Truncated {
		t.Fatalf("keys = %d, truncated = %v", len(report.SSHKeys.Keys), report.SSHKeys.Truncated)
	}
}

type unreadableHost struct{ *fakeHost }

func (h unreadableHost) ReadFile(path string) ([]byte, error) {
	if path == "/home/deploy/.ssh/authorized_keys" {
		return nil, fs.ErrPermission
	}
	return h.fakeHost.ReadFile(path)
}

func TestCollectSSHKeysNamesAFileItCannotReadAndKeepsTheRest(t *testing.T) {
	report := Report{}
	err := collectSSHKeys(context.Background(), unreadableHost{ubuntuServer(t)}, &report)
	if !errors.Is(err, fs.ErrPermission) || len(report.SSHKeys.Keys) != 2 {
		t.Fatalf("err = %v, keys = %+v", err, report.SSHKeys.Keys)
	}
	if err := collectSSHKeys(context.Background(), &fakeHost{}, &report); err == nil {
		t.Fatal("no /etc/passwd must be an error")
	}
}

func signInHost(t *testing.T) *fakeHost {
	host := ubuntuServer(t)
	at := func(value string) time.Time { parsed, _ := time.Parse(time.RFC3339, value); return parsed }
	wtmp := append(append(append(append(
		// sshd's own record of the key sign-in, a second after its journal line.
		utmpRecord(utmpUserProcess, "pts/0", "root", "203.0.113.4", at("2026-09-13T09:00:01Z")),
		// Tailscale SSH runs login -f, which records the tailnet address.
		utmpRecord(utmpUserProcess, "pts/1", "root", "100.101.102.103", at("2026-09-13T12:00:00Z"))...),
		utmpRecord(utmpUserProcess, "tty1", "root", "", at("2026-09-20T08:00:00Z"))...),
		utmpRecord(8, "pts/0", "", "", at("2026-09-20T08:30:00Z"))...),
		// Older than 30 days: left out.
		utmpRecord(utmpUserProcess, "pts/2", "root", "192.0.2.1", at("2026-08-01T00:00:00Z"))...)
	host.files["/var/log/wtmp"] = string(wtmp) + "trailing partial record"
	// The rotated copy holds a sign-in whose journal line is gone.
	host.files["/var/log/wtmp.1"] = string(utmpRecord(utmpUserProcess, "pts/3", "deploy", "2001:db8::9", at("2026-09-01T10:00:00Z")))
	host.commands[journalQuery] = fixture(t, "journal-signins.txt")
	host.stats["/var/log/journal"] = fakeInfo{mode: fs.ModeDir}
	return host
}

func TestCollectSignInsMergesTheJournalAndWtmp(t *testing.T) {
	report := Report{CollectedAt: signInNow}
	if err := collectSignIns(context.Background(), signInHost(t), &report); err != nil {
		t.Fatal(err)
	}
	at := func(value string) time.Time { parsed, _ := time.Parse(time.RFC3339, value); return parsed }
	want := []SignIn{
		{At: at("2026-09-20T08:00:00Z"), Account: "root", Method: MethodConsole, Line: "tty1"},
		{At: at("2026-09-13T12:00:00Z"), Account: "root", Source: "100.101.102.103", Method: MethodTailscale, Identity: "alice@example.com", Line: "pts/1"},
		{At: at("2026-09-13T11:00:00Z"), Account: "deploy", Source: "198.51.100.9", Method: MethodSSHOther},
		{At: at("2026-09-13T10:00:00Z"), Account: "deploy", Source: "2001:db8::7", Method: MethodSSHPassword},
		{At: at("2026-09-13T09:00:00Z"), Account: "root", Source: "203.0.113.4", Method: MethodSSHKey, KeyFingerprint: edPrint, Line: "pts/0"},
		{At: at("2026-09-01T10:00:00Z"), Account: "deploy", Source: "2001:db8::9", Method: MethodRemote, Line: "pts/3"},
	}
	if !reflect.DeepEqual(report.SignIns.Entries, want) {
		t.Fatalf("sign-ins =\n%+v\nwant\n%+v", report.SignIns.Entries, want)
	}
	if !report.SignIns.Wtmp || !report.SignIns.Journal || !report.SignIns.JournalPersistent {
		t.Fatalf("sources = %+v", report.SignIns)
	}
}

func TestCollectSignInsWorksFromEitherSourceAlone(t *testing.T) {
	// No wtmp, as on systems that moved to wtmpdb, and a journal kept only in memory.
	host := signInHost(t)
	delete(host.files, "/var/log/wtmp")
	delete(host.files, "/var/log/wtmp.1")
	delete(host.stats, "/var/log/journal")
	report := Report{CollectedAt: signInNow}
	if err := collectSignIns(context.Background(), host, &report); err != nil {
		t.Fatal(err)
	}
	if len(report.SignIns.Entries) != 4 || report.SignIns.Wtmp || report.SignIns.JournalPersistent {
		t.Fatalf("journal only = %+v", report.SignIns)
	}

	// No journal: wtmp alone cannot tell how anyone signed in.
	host = signInHost(t)
	delete(host.commands, journalQuery)
	report = Report{CollectedAt: signInNow}
	if err := collectSignIns(context.Background(), host, &report); err != nil {
		t.Fatal(err)
	}
	if len(report.SignIns.Entries) != 4 || report.SignIns.Journal || report.SignIns.Entries[1].Method != MethodRemote {
		t.Fatalf("wtmp only = %+v", report.SignIns)
	}

	// A journal with no sign-in at all makes journalctl --grep exit 1.
	host = signInHost(t)
	host.commands[journalQuery] = ""
	host.failing[journalQuery] = true
	report = Report{CollectedAt: signInNow}
	if err := collectSignIns(context.Background(), host, &report); err != nil || !report.SignIns.Journal {
		t.Fatalf("empty journal: %v %+v", err, report.SignIns)
	}

	delete(host.commands, journalQuery)
	delete(host.failing, journalQuery)
	delete(host.files, "/var/log/wtmp")
	delete(host.files, "/var/log/wtmp.1")
	if err := collectSignIns(context.Background(), host, &report); err == nil || len(report.SignIns.Entries) != 0 {
		t.Fatalf("no source: %v %+v", err, report.SignIns)
	}
}

func TestCollectSignInsKeepsTheNewestFifty(t *testing.T) {
	host := signInHost(t)
	var wtmp []byte
	for index := range 80 {
		wtmp = append(wtmp, utmpRecord(utmpUserProcess, "tty1", "root", "", signInNow.Add(-time.Duration(index)*time.Hour))...)
	}
	host.files["/var/log/wtmp"] = string(wtmp)
	report := Report{CollectedAt: signInNow}
	if err := collectSignIns(context.Background(), host, &report); err != nil {
		t.Fatal(err)
	}
	entries := report.SignIns.Entries
	if len(entries) != signInLimit || !entries[0].At.Equal(signInNow) || !entries[49].At.Equal(signInNow.Add(-49*time.Hour)) {
		t.Fatalf("entries = %d, first %v, last %v", len(entries), entries[0].At, entries[len(entries)-1].At)
	}
}

func TestSameAddressComparesMappedAddresses(t *testing.T) {
	if !sameAddress("::ffff:203.0.113.4", "203.0.113.4") || sameAddress("203.0.113.4", "203.0.113.5") || !sameAddress("host.example", "host.example") {
		t.Fatal("sameAddress")
	}
}

// The ports a rebuilt lockdown leaves open are the ones OpenSSH listens on, and its default when sshd does not say.
func TestSSHPortsAreSshdsOwn(t *testing.T) {
	host := ubuntuServer(t)
	host.commands["sshd -T"] = "port 2222\nport 22\n"
	if got := SSHPorts(context.Background(), host); !reflect.DeepEqual(got, []int{2222, 22}) {
		t.Errorf("ports %v", got)
	}
	host.commands["sshd -T"] = ""
	if got := SSHPorts(context.Background(), host); !reflect.DeepEqual(got, []int{22}) {
		t.Errorf("without a port: %v", got)
	}
	host.failing["sshd -T"] = true
	if got := SSHPorts(context.Background(), host); !reflect.DeepEqual(got, []int{22}) {
		t.Errorf("without an answer: %v", got)
	}
}
