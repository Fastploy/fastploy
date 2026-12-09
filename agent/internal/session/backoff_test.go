package session

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func TestBackoffDoublesFromTwoSecondsToThirtyWithJitter(t *testing.T) {
	for _, tc := range []struct {
		random float64
		want   []time.Duration
	}{
		// The least jitter: half of each ceiling, so the first retry waits a second.
		{0, []time.Duration{1, 2, 4, 8, 15, 15, 15}},
		// The most: just under each ceiling, so even the first retry is spread over a second.
		{0.999999, []time.Duration{2, 4, 8, 16, 30, 30, 30}},
	} {
		backoff := NewBackoff(func() float64 { return tc.random })
		for attempt, want := range tc.want {
			got := backoff.Next().Round(time.Second)
			if got != want*time.Second {
				t.Fatalf("random %v, attempt %d: delay %s, want %s", tc.random, attempt, got, want*time.Second)
			}
		}
	}
}

func TestBackoffNeverWaitsOutsideOneToThirtySeconds(t *testing.T) {
	backoff := NewBackoff(nil)
	for attempt := range 1000 {
		if delay := backoff.Next(); delay < time.Second || delay > 30*time.Second {
			t.Fatalf("attempt %d waits %s", attempt, delay)
		}
	}
}

func TestTheFirstRetryIsSpreadOverOneToTwoSeconds(t *testing.T) {
	first := map[time.Duration]bool{}
	for range 200 {
		delay := NewBackoff(nil).Next()
		if delay < time.Second || delay >= 2*time.Second {
			t.Fatalf("a first retry waits %s", delay)
		}
		first[delay.Truncate(100*time.Millisecond)] = true
	}
	// Agents that lost one gateway at once do not all come back a second later.
	if len(first) < 5 {
		t.Fatalf("200 first retries fell in %d tenths of a second", len(first))
	}
}

func TestDelayAfterASessionThatHeldStartsAgainFromTheFirst(t *testing.T) {
	backoff := NewBackoff(func() float64 { return 0.999999 })
	for range 6 {
		backoff.Next()
	}
	if delay := nextDelay(backoff, time.Second, errors.New("dropped"), nil); delay < 29*time.Second {
		t.Fatalf("a session that dropped at once waits %s, want the ceiling", delay)
	}
	if delay := nextDelay(backoff, stableAfter, errors.New("gateway restarted"), nil); delay.Round(time.Second) != 2*time.Second {
		t.Fatalf("a session that held waits %s, want the first delay", delay)
	}
}

func TestTooManyAttemptsWaitTheLongestDelayJittered(t *testing.T) {
	limited := &identity.RefusedError{Status: http.StatusTooManyRequests, Reason: "Too many attempts."}
	for random, want := range map[float64]time.Duration{0: maxDelay, 0.5: 37500 * time.Millisecond, 0.999999: 45 * time.Second} {
		backoff := NewBackoff(func() float64 { return random })
		if delay := nextDelay(backoff, 0, limited, nil).Round(time.Millisecond); delay != want {
			t.Fatalf("random %v: a 429 waits %s, want %s", random, delay, want)
		}
	}
	backoff := NewBackoff(func() float64 { return 0 })
	nextDelay(backoff, 0, limited, nil)
	unavailable := &identity.RefusedError{Status: http.StatusServiceUnavailable, Reason: "Try again."}
	if delay := nextDelay(backoff, 0, unavailable, nil); delay != time.Second {
		t.Fatalf("a 503 after a 429 waits %s, want the backoff's first", delay)
	}
}

func TestRefusalWaitsTenMinutesAndIsHeard(t *testing.T) {
	var heard []string
	backoff := NewBackoff(nil)
	for _, reason := range []string{v1.RefusedFenced, v1.RefusedRevoked, v1.RefusedProtocol} {
		err := &RefusedError{Refusal: v1.Refusal{Refused: reason, Protocol: v1.ProtocolRange{Min: 1, Max: 1}}}
		delay := nextDelay(backoff, 0, err, func(refusal v1.Refusal) { heard = append(heard, refusal.Refused) })
		if delay != 10*time.Minute {
			t.Fatalf("%s waits %s", reason, delay)
		}
	}
	if len(heard) != 3 || heard[0] != v1.RefusedFenced {
		t.Fatalf("heard %v", heard)
	}
}
