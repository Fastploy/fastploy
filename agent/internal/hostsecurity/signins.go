package hostsecurity

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/netip"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// signInLimit and signInWindow bound the sign-ins one report carries: the newest 50 of the last 30 days.
	signInLimit  = 50
	signInWindow = 30 * 24 * time.Hour
	// journalLineLimit bounds the journal lines read; each sign-in writes one.
	journalLineLimit = 1000
	// sameSignIn is how far apart the journal's and wtmp's record of one sign-in may be.
	sameSignIn = 2 * time.Minute
)

// Sign-in methods. A wtmp entry the journal does not explain is REMOTE when it names an address: the
// method is unknown, because sshd's line about it is gone.
const (
	MethodSSHKey      = "SSH_KEY"
	MethodSSHPassword = "SSH_PASSWORD"
	MethodSSHOther    = "SSH_OTHER"
	MethodTailscale   = "TAILSCALE_SSH"
	MethodConsole     = "CONSOLE"
	MethodRemote      = "REMOTE"
)

// SignIns are the latest sign-ins to the Server. The Fastploy Server terminal never appears: it starts its
// shell with systemd-run, which neither sshd nor login records.
type SignIns struct {
	Entries []SignIn `json:"entries"`
	// Sources says which records could be read. Without a persistent journal, sshd's and Tailscale's lines
	// only go back to the last restart.
	Wtmp              bool `json:"wtmp"`
	Journal           bool `json:"journal"`
	JournalPersistent bool `json:"journalPersistent"`
}

type SignIn struct {
	At      time.Time `json:"at"`
	Account string    `json:"account"`
	Source  string    `json:"source"`
	Method  string    `json:"method"`
	// KeyFingerprint is the SHA256 fingerprint sshd logged for a key sign-in.
	KeyFingerprint string `json:"keyFingerprint"`
	// Identity is who Tailscale says signed in, such as alice@example.com.
	Identity string `json:"identity"`
	Line     string `json:"line"`
}

var (
	sshdAccepted     = regexp.MustCompile(`Accepted (\S+) for (\S+) from (\S+) port \d+(?: ssh2)?(?:: \S+ (SHA256:\S+))?`)
	tailscaleSession = regexp.MustCompile(`handling new SSH connection from (\S+) \(([^)]+)\) to ssh-user "([^"]+)"`)
)

func collectSignIns(ctx context.Context, host Host, report *Report) error {
	report.SignIns = SignIns{Entries: []SignIn{}}
	since := report.CollectedAt.Add(-signInWindow)
	journal, journalErr := journalSignIns(ctx, host, "-30d")
	wtmp, wtmpRead := wtmpSignIns(host)
	report.SignIns.Journal = journalErr == nil
	report.SignIns.Wtmp = wtmpRead
	_, persistentErr := host.Stat("/var/log/journal")
	report.SignIns.JournalPersistent = journalErr == nil && persistentErr == nil
	if journalErr != nil && !wtmpRead {
		return errors.New("neither wtmp nor the journal could be read: " + journalErr.Error())
	}
	entries := mergeSignIns(journal, wtmp)
	recent := []SignIn{}
	for _, entry := range entries {
		if !entry.At.Before(since) && !entry.At.After(report.CollectedAt.Add(time.Hour)) {
			recent = append(recent, entry)
		}
	}
	sort.SliceStable(recent, func(i, j int) bool { return recent[i].At.After(recent[j].At) })
	if len(recent) > signInLimit {
		recent = recent[:signInLimit]
	}
	report.SignIns.Entries = recent
	return nil
}

// journalSignIns reads sshd's "Accepted" lines and Tailscale SSH's session lines since a journalctl time, such
// as "-30d". OpenSSH 9.8 and later log from sshd-session, earlier releases from sshd.
func journalSignIns(ctx context.Context, host Host, since string) ([]SignIn, error) {
	output, err := host.Run(ctx, "journalctl", "--no-pager", "--quiet", "--output=json",
		"--output-fields=MESSAGE,SYSLOG_IDENTIFIER", "--since="+since, "--lines="+strconv.Itoa(journalLineLimit),
		"--identifier=sshd", "--identifier=sshd-session", "--identifier=tailscaled",
		"--grep=Accepted |handling new SSH connection")
	// journalctl exits 1 when --grep matches nothing; the empty output is still a valid answer.
	if err != nil && !strings.Contains(err.Error(), "exit status 1") {
		return nil, err
	}
	return parseJournal(output), nil
}

type journalEntry struct {
	Timestamp string          `json:"__REALTIME_TIMESTAMP"`
	Message   json.RawMessage `json:"MESSAGE"`
}

func parseJournal(output []byte) []SignIn {
	signIns := []SignIn{}
	scanner := bufio.NewScanner(bytes.NewReader(output))
	scanner.Buffer(make([]byte, 64<<10), 1<<20)
	for scanner.Scan() {
		var entry journalEntry
		// A message that is not UTF-8 arrives as an array of bytes; it is not a line Fastploy reads.
		var message string
		if json.Unmarshal(scanner.Bytes(), &entry) != nil || json.Unmarshal(entry.Message, &message) != nil {
			continue
		}
		micros, err := strconv.ParseInt(entry.Timestamp, 10, 64)
		if err != nil {
			continue
		}
		if signIn, ok := parseSignInMessage(message); ok {
			signIn.At = time.UnixMicro(micros).UTC()
			signIns = append(signIns, signIn)
		}
	}
	return signIns
}

func parseSignInMessage(message string) (SignIn, bool) {
	if match := sshdAccepted.FindStringSubmatch(message); match != nil {
		method := MethodSSHOther
		switch match[1] {
		case "publickey":
			method = MethodSSHKey
		case "password":
			method = MethodSSHPassword
		}
		return SignIn{Account: match[2], Source: match[3], Method: method, KeyFingerprint: match[4]}, true
	}
	if match := tailscaleSession.FindStringSubmatch(message); match != nil {
		return SignIn{Account: match[3], Source: match[2], Method: MethodTailscale, Identity: match[1]}, true
	}
	return SignIn{}, false
}

// utmp records are 384 bytes on every 64-bit Linux Fastploy supports (amd64 and arm64), with 32-bit times.
const (
	utmpSize        = 384
	utmpUserProcess = 7
)

// wtmpSignIns reads the sign-ins in wtmp and the copy logrotate keeps. Each sign-in through sshd, login or
// Tailscale SSH (which runs login -f) writes one record. ok is false when neither file could be read, as on
// systems that moved to wtmpdb.
func wtmpSignIns(host Host) (signIns []SignIn, ok bool) {
	signIns = []SignIn{}
	for _, file := range []string{"/var/log/wtmp.1", "/var/log/wtmp"} {
		content, err := host.ReadFile(file)
		if err != nil {
			continue
		}
		ok = true
		signIns = append(signIns, parseWtmp(content)...)
	}
	return signIns, ok
}

func parseWtmp(content []byte) []SignIn {
	signIns := []SignIn{}
	for offset := 0; offset+utmpSize <= len(content); offset += utmpSize {
		record := content[offset : offset+utmpSize]
		if binary.LittleEndian.Uint16(record[0:2]) != utmpUserProcess {
			continue
		}
		line := cString(record[8:40])
		account := cString(record[44:76])
		source := cString(record[76:332])
		seconds := int64(int32(binary.LittleEndian.Uint32(record[340:344])))
		if account == "" {
			continue
		}
		method := MethodRemote
		if source == "" || strings.HasPrefix(source, ":") {
			method, source = MethodConsole, ""
		}
		signIns = append(signIns, SignIn{At: time.Unix(seconds, 0).UTC(), Account: account, Source: source, Method: method, Line: line})
	}
	return signIns
}

func cString(field []byte) string {
	if end := bytes.IndexByte(field, 0); end >= 0 {
		field = field[:end]
	}
	return strings.ToValidUTF8(string(field), "")
}

// mergeSignIns keeps every journal sign-in, which knows the method, and each wtmp record the journal does not
// explain: console sign-ins, and remote ones whose journal lines are gone.
func mergeSignIns(journal, wtmp []SignIn) []SignIn {
	merged := append([]SignIn{}, journal...)
	for _, record := range wtmp {
		explained := false
		for index, entry := range journal {
			if entry.Account == record.Account && sameAddress(entry.Source, record.Source) && within(entry.At, record.At, sameSignIn) {
				merged[index].Line = record.Line
				explained = true
				break
			}
		}
		if !explained {
			merged = append(merged, record)
		}
	}
	return merged
}

func sameAddress(left, right string) bool {
	a, errA := netip.ParseAddr(left)
	b, errB := netip.ParseAddr(right)
	if errA == nil && errB == nil {
		return a.Unmap() == b.Unmap()
	}
	return left == right
}

func within(a, b time.Time, limit time.Duration) bool {
	difference := a.Sub(b)
	return difference <= limit && difference >= -limit
}

// SignInMarker changes whenever someone signs in: wtmp grows with every session, and the journal gets an
// "Accepted" or Tailscale SSH line. Reading it costs one stat and a journal query over the last minutes, so
// the Agent can check it every minute and send a report only when it moved.
type SignInMarker struct {
	WtmpSize     int64
	WtmpModified time.Time
	// JournalLatest is the newest sign-in line in the journal since the previous check.
	JournalLatest time.Time
}

// Moved says whether someone signed in between the two readings.
func (m SignInMarker) Moved(previous SignInMarker) bool {
	return m.WtmpSize != previous.WtmpSize || !m.WtmpModified.Equal(previous.WtmpModified) ||
		m.JournalLatest.After(previous.JournalLatest)
}

// signInMarkerOverlap reads the journal from a little before the previous check, so a line written while it
// ran is not missed. A line seen twice keeps its time and does not count as new.
const signInMarkerOverlap = time.Minute

// ReadSignInMarker reads the marker now, looking at journal lines since the previous check, or none.
func ReadSignInMarker(ctx context.Context, host Host, previous SignInMarker, checkedAt time.Time) SignInMarker {
	marker := SignInMarker{JournalLatest: previous.JournalLatest}
	if info, err := host.Stat("/var/log/wtmp"); err == nil {
		marker.WtmpSize, marker.WtmpModified = info.Size(), info.ModTime()
	}
	if checkedAt.IsZero() {
		return marker
	}
	since := "@" + strconv.FormatInt(checkedAt.Add(-signInMarkerOverlap).Unix(), 10)
	signIns, _ := journalSignIns(ctx, host, since)
	for _, signIn := range signIns {
		if signIn.At.After(marker.JournalLatest) {
			marker.JournalLatest = signIn.At
		}
	}
	return marker
}
