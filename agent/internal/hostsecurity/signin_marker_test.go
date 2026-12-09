package hostsecurity

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestReadSignInMarkerSeesWtmpGrowAndNewJournalLines(t *testing.T) {
	host := signInHost(t)
	host.stats["/var/log/wtmp"] = fakeInfo{size: 384 * 5, modTime: signInNow}
	checkedAt := time.Unix(1789300800, 0)
	recent := strings.Replace(journalQuery, "--since=-30d", "--since=@1789300740", 1)
	host.commands[recent] = fixture(t, "journal-signins.txt")

	// The first reading only stats wtmp; the report sent at start covers the journal.
	first := ReadSignInMarker(context.Background(), host, SignInMarker{}, time.Time{})
	if first.WtmpSize != 384*5 || !first.WtmpModified.Equal(signInNow) || !first.JournalLatest.IsZero() {
		t.Fatalf("first = %+v", first)
	}
	for _, ran := range host.ran {
		if strings.HasPrefix(ran, "journalctl") {
			t.Fatalf("the first reading ran %q", ran)
		}
	}

	second := ReadSignInMarker(context.Background(), host, first, checkedAt)
	if !second.JournalLatest.Equal(time.UnixMicro(1789300800000000)) || !second.Moved(first) {
		t.Fatalf("second = %+v", second)
	}
	// The same journal lines read again, as the overlap does, are not a new sign-in.
	if third := ReadSignInMarker(context.Background(), host, second, checkedAt); third.Moved(second) {
		t.Fatalf("third = %+v", third)
	}

	host.stats["/var/log/wtmp"] = fakeInfo{size: 384 * 6, modTime: signInNow.Add(time.Second)}
	delete(host.commands, recent)
	grown := ReadSignInMarker(context.Background(), host, second, checkedAt)
	if !grown.Moved(second) || !grown.JournalLatest.Equal(second.JournalLatest) {
		t.Fatalf("grown = %+v", grown)
	}

	// Without wtmp or a journal, nothing ever moves.
	empty := &fakeHost{stats: map[string]fakeInfo{}, commands: map[string]string{}}
	if ReadSignInMarker(context.Background(), empty, SignInMarker{}, checkedAt).Moved(SignInMarker{}) {
		t.Fatal("an empty Server moved")
	}
}
