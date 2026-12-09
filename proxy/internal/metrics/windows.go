package metrics

import (
	"net/http"
	"sort"
	"sync"
	"time"
)

const windowSeconds = 60

// windows keeps each App's requests of the last minute in one-second slots of latency buckets, and its totals since
// the proxy started.
type windows struct {
	now       func() time.Time
	startedAt time.Time
	lock      sync.Mutex
	apps      map[string]*appWindow
	totals    map[string]*appTotals
}

type appWindow struct {
	slots    [windowSeconds]slot
	inflight int64
}

type slot struct {
	second  int64
	count   uint64
	buckets [len(LatencyBuckets) + 1]uint64
	// The requests traffic protection refused: the rate limit and open request cap (429), allowed addresses (403).
	rateLimited uint64
	blocked     uint64
}

// appTotals are an App's counts since the proxy started, which only grow: the usage sampler compares two readings.
type appTotals struct {
	requests  uint64
	responses [4]uint64
	seconds   float64
	buckets   [len(LatencyBuckets) + 1]uint64
	// The requests traffic protection refused, as in a slot.
	rateLimited uint64
	blocked     uint64
}

// statusClasses name the status classes Totals.Responses counts, by the status's first digit less 2.
var statusClasses = [...]string{"2xx", "3xx", "4xx", "5xx"}

// Totals are an App's counts since the proxy started (Stats.StartedAt): the requests it answered, by status class,
// the sum of their durations in seconds and their latency buckets (each bucket's own count, LatencyBuckets' bounds
// and the overflow last), and the requests its traffic protection refused (429 and 403), which the others leave out.
type Totals struct {
	Requests        uint64            `json:"requests"`
	Responses       map[string]uint64 `json:"responses"`
	DurationSeconds float64           `json:"durationSeconds"`
	Buckets         []uint64          `json:"buckets"`
	RateLimited     uint64            `json:"rateLimited"`
	Blocked         uint64            `json:"blocked"`
}

type appSnapshot struct {
	// Requests is the number of requests that ended in the last minute, and RatePerSecond their average rate.
	Requests      uint64  `json:"requests"`
	RatePerSecond float64 `json:"ratePerSecond"`
	// P50 and P95 are latency percentiles in seconds, interpolated within the histogram's buckets.
	P50      float64 `json:"p50"`
	P95      float64 `json:"p95"`
	InFlight int64   `json:"inFlight"`
	// RateLimited and Blocked are the requests of the last minute the App's traffic protection refused with 429
	// (the rate limit and the open request cap) and 403 (allowed addresses).
	RateLimited uint64 `json:"rateLimited"`
	Blocked     uint64 `json:"blocked"`
	Totals      Totals `json:"totals"`
}

func newWindows(now func() time.Time) *windows {
	return &windows{now: now, startedAt: now().UTC(), apps: map[string]*appWindow{}, totals: map[string]*appTotals{}}
}

// total is the App's totals; call it with the lock held.
func (w *windows) total(appID string) *appTotals {
	totals := w.totals[appID]
	if totals == nil {
		totals = &appTotals{}
		w.totals[appID] = totals
	}
	return totals
}

func (w *windows) app(appID string) *appWindow {
	window := w.apps[appID]
	if window == nil {
		window = &appWindow{}
		w.apps[appID] = window
	}
	return window
}

// current is the App's slot of this second, emptied when it last held an older one; call it with the lock held.
func (w *windows) current(appID string) *slot {
	second := w.now().Unix()
	current := &w.app(appID).slots[second%windowSeconds]
	if current.second != second {
		*current = slot{second: second}
	}
	return current
}

func (w *windows) observe(appID string, status int, duration time.Duration) {
	w.lock.Lock()
	defer w.lock.Unlock()

	bucket := sort.SearchFloat64s(LatencyBuckets[:], duration.Seconds())
	current := w.current(appID)
	current.count++
	current.buckets[bucket]++
	totals := w.total(appID)
	totals.requests++
	totals.seconds += duration.Seconds()
	totals.buckets[bucket]++
	if class := status/100 - 2; class >= 0 && class < len(statusClasses) {
		totals.responses[class]++
	}
}

func (w *windows) refused(appID string, status int) {
	if appID == "" {
		return
	}
	w.lock.Lock()
	defer w.lock.Unlock()

	current, totals := w.current(appID), w.total(appID)
	switch status {
	case http.StatusTooManyRequests:
		current.rateLimited++
		totals.rateLimited++
	case http.StatusForbidden:
		current.blocked++
		totals.blocked++
	}
}

func (w *windows) inflight(appID string, delta int64) {
	if appID == "" {
		return
	}
	w.lock.Lock()
	defer w.lock.Unlock()

	w.app(appID).inflight += delta
}

func (w *windows) snapshot() map[string]appSnapshot {
	w.lock.Lock()
	defer w.lock.Unlock()

	now := w.now().Unix()
	result := map[string]appSnapshot{}
	for appID, window := range w.apps {
		if snapshot, active := window.snapshot(now); active {
			result[appID] = snapshot
		} else {
			delete(w.apps, appID)
		}
	}
	// An App keeps its totals after a quiet minute: they count since the proxy started.
	for appID := range w.totals {
		result[appID] = result[appID]
	}
	for appID, snapshot := range result {
		snapshot.Totals = w.total(appID).snapshot()
		result[appID] = snapshot
	}
	return result
}

// snapshot is the window's last minute at now, and whether anything happened in it or is still open.
func (window *appWindow) snapshot(now int64) (appSnapshot, bool) {
	var buckets [len(LatencyBuckets) + 1]uint64
	var total, rateLimited, blocked uint64
	for _, s := range window.slots {
		if s.second <= now-windowSeconds || s.second > now {
			continue
		}
		total += s.count
		rateLimited += s.rateLimited
		blocked += s.blocked
		for i, count := range s.buckets {
			buckets[i] += count
		}
	}
	return appSnapshot{
		Requests:      total,
		RatePerSecond: float64(total) / windowSeconds,
		P50:           quantile(buckets[:], total, 0.5),
		P95:           quantile(buckets[:], total, 0.95),
		InFlight:      window.inflight,
		RateLimited:   rateLimited,
		Blocked:       blocked,
	}, total > 0 || rateLimited > 0 || blocked > 0 || window.inflight != 0
}

func (totals *appTotals) snapshot() Totals {
	responses := make(map[string]uint64, len(statusClasses))
	for i, class := range statusClasses {
		responses[class] = totals.responses[i]
	}
	return Totals{Requests: totals.requests, Responses: responses, DurationSeconds: totals.seconds,
		Buckets: append([]uint64(nil), totals.buckets[:]...), RateLimited: totals.rateLimited, Blocked: totals.blocked}
}

// quantile interpolates linearly inside the bucket that holds the rank; the overflow bucket reads as the last
// bound.
func quantile(buckets []uint64, total uint64, q float64) float64 {
	if total == 0 {
		return 0
	}
	rank := q * float64(total)
	var cumulative float64
	for i, count := range buckets {
		if count == 0 || cumulative+float64(count) < rank {
			cumulative += float64(count)
			continue
		}
		if i == len(LatencyBuckets) {
			return LatencyBuckets[len(LatencyBuckets)-1]
		}
		lower := 0.0
		if i > 0 {
			lower = LatencyBuckets[i-1]
		}
		return lower + (LatencyBuckets[i]-lower)*(rank-cumulative)/float64(count)
	}
	return LatencyBuckets[len(LatencyBuckets)-1]
}
