package runtime

import "time"

// The restart backoff, which "keeps restarting" in the dashboard relies on: 10 seconds, doubling to 5
// minutes, back to the start once a container ran 10 minutes.
const (
	backoffFirst = 10 * time.Second
	backoffMax   = 5 * time.Minute
	backoffReset = 10 * time.Minute
)

// backoff is how long to wait before the next start after crashes consecutive failures (the first is 1).
func backoff(crashes int) time.Duration {
	if crashes <= 0 {
		return 0
	}
	delay := backoffFirst
	for range crashes - 1 {
		delay *= 2
		if delay >= backoffMax {
			return backoffMax
		}
	}
	return delay
}

// nextCrashes is the count of consecutive failures after a run of ran ended: a run of 10 minutes or more starts the
// count again.
func nextCrashes(crashes int, ran time.Duration) int {
	if ran >= backoffReset {
		return 1
	}
	return crashes + 1
}
