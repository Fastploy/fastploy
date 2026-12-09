package middleware

import (
	"math"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// inFlight caps each visitor's open requests; a WebSocket counts while it is open.
type inFlight struct {
	amount int
	lock   sync.Mutex
	open   map[string]int
}

func newInFlight(amount int) *inFlight {
	return &inFlight{amount: amount, open: map[string]int{}}
}

func (f *inFlight) acquire(key string) bool {
	f.lock.Lock()
	defer f.lock.Unlock()
	if f.open[key] >= f.amount {
		return false
	}
	f.open[key]++
	return true
}

func (f *inFlight) release(key string) {
	f.lock.Lock()
	defer f.lock.Unlock()
	if f.open[key] <= 1 {
		delete(f.open, key)
		return
	}
	f.open[key]--
}

// rateLimiter is a token bucket per visitor: average requests per period, bursts up to burst, and a request that
// would wait longer than maxDelay for a token refused with 429 and Retry-After; a shorter wait is served late rather
// than refused.
type rateLimiter struct {
	rate     float64 // tokens per second
	burst    float64
	maxDelay time.Duration
	now      func() time.Time

	lock      sync.Mutex
	buckets   map[string]*bucket
	lastSweep time.Time
}

type bucket struct {
	tokens float64
	last   time.Time
}

func newRateLimiter(average float64, period time.Duration, burst int) *rateLimiter {
	rate := average / period.Seconds()
	maxDelay := 500 * time.Millisecond
	if rate >= 1 {
		maxDelay = time.Second / (time.Duration(rate) * 2)
	}
	return &rateLimiter{
		rate:     rate,
		burst:    float64(burst),
		maxDelay: maxDelay,
		now:      time.Now,
		buckets:  map[string]*bucket{},
	}
}

// reserve takes a token for key and returns how long the request must wait for it, or false and the wait when
// that is longer than maxDelay, in which case no token is taken.
func (l *rateLimiter) reserve(key string) (time.Duration, bool) {
	l.lock.Lock()
	defer l.lock.Unlock()

	now := l.now()
	l.sweep(now)
	b := l.buckets[key]
	if b == nil {
		b = &bucket{tokens: l.burst, last: now}
		l.buckets[key] = b
	}
	b.tokens = math.Min(l.burst, b.tokens+now.Sub(b.last).Seconds()*l.rate)
	b.last = now

	remaining := b.tokens - 1
	var delay time.Duration
	if remaining < 0 {
		delay = time.Duration(-remaining / l.rate * float64(time.Second))
	}
	if delay > l.maxDelay {
		return delay, false
	}
	b.tokens = remaining
	return delay, true
}

// sweep forgets buckets that have refilled completely, which behave exactly like a new one; once a minute.
func (l *rateLimiter) sweep(now time.Time) {
	if now.Sub(l.lastSweep) < time.Minute {
		return
	}
	l.lastSweep = now
	full := time.Duration(l.burst / l.rate * float64(time.Second))
	for key, b := range l.buckets {
		if now.Sub(b.last) > full {
			delete(l.buckets, key)
		}
	}
}

// wait holds the request for its token; false when it is refused, with Retry-After set.
func (l *rateLimiter) wait(r *http.Request, key string, w http.ResponseWriter) bool {
	delay, ok := l.reserve(key)
	if !ok {
		w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(delay.Seconds()))))
		w.Header().Set("X-Retry-In", delay.String())
		return false
	}
	if delay <= 0 {
		return true
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-r.Context().Done():
		return false
	}
}
