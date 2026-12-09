package session

import (
	"math/rand/v2"
	"time"
)

const (
	firstCeiling = 2 * time.Second
	maxDelay     = 30 * time.Second
)

// Backoff is the delay before the next session after a failed one: a ceiling that doubles from 2 to 30 seconds,
// and a delay drawn between half the ceiling and the ceiling, so the first retry waits 1 to 2 seconds. So a restarted
// gateway is reached again within 30 seconds of being back, and many Agents that lost it at once do not return in
// step, not even on their first retry.
type Backoff struct {
	attempt int
	random  func() float64
}

// NewBackoff draws its jitter from random, a value in [0, 1); nil uses math/rand.
func NewBackoff(random func() float64) *Backoff {
	if random == nil {
		random = rand.Float64
	}
	return &Backoff{random: random}
}

// Next is the delay before the next attempt.
func (b *Backoff) Next() time.Duration {
	ceiling := maxDelay
	if b.attempt < 4 {
		ceiling = firstCeiling << b.attempt
		b.attempt++
	}
	half := ceiling / 2
	return half + time.Duration(b.random()*float64(half))
}

// Limited is the delay after a 429: the longest delay and up to half of it again, drawn, so Agents limited together
// do not return together. It leaves the backoff where it was.
func (b *Backoff) Limited() time.Duration {
	return maxDelay + time.Duration(b.random()*float64(maxDelay/2))
}

// Reset starts the delays from the shortest again, after a session that held.
func (b *Backoff) Reset() { b.attempt = 0 }
