package middleware

import (
	"crypto/sha256"
	"net/http"
	"sync"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/config"
)

// rememberFor is how long a passed check is trusted without asking again: a bcrypt comparison, or the control
// plane's answer about a team login cookie.
const rememberFor = time.Minute

// maxRemembered bounds the passed checks kept; when full, the expired ones go, or else all of them.
const maxRemembered = 100_000

// Protect wraps next in the route's protection: password protection or team login. It runs after the redirect to
// HTTPS, so a password or a login cookie never travels in clear text.
func Protect(protection *config.Protection, next http.Handler) http.Handler {
	if protection == nil {
		return next
	}
	if protection.Kind == config.ProtectionTeam {
		return NewTeamLogin(protection.VerifyURL, protection.Cookie).Wrap(next)
	}
	return NewBasicAuth(protection.Logins).Wrap(next)
}

// memo remembers passed checks by a digest of what was checked, for rememberFor.
type memo struct {
	lock    sync.Mutex
	entries map[[sha256.Size]byte]time.Time
}

func newMemo() *memo {
	return &memo{entries: map[[sha256.Size]byte]time.Time{}}
}

// key digests the parts, separated so no two lists of parts share a key.
func key(parts ...string) [sha256.Size]byte {
	hash := sha256.New()
	for _, part := range parts {
		hash.Write([]byte(part))
		hash.Write([]byte{0})
	}
	var sum [sha256.Size]byte
	hash.Sum(sum[:0])
	return sum
}

func (m *memo) passed(key [sha256.Size]byte, now time.Time) bool {
	m.lock.Lock()
	defer m.lock.Unlock()
	expires, ok := m.entries[key]
	return ok && now.Before(expires)
}

func (m *memo) remember(key [sha256.Size]byte, now time.Time) {
	m.lock.Lock()
	defer m.lock.Unlock()
	if len(m.entries) >= maxRemembered {
		for entry, expires := range m.entries {
			if !now.Before(expires) {
				delete(m.entries, entry)
			}
		}
		if len(m.entries) >= maxRemembered {
			clear(m.entries)
		}
	}
	m.entries[key] = now.Add(rememberFor)
}
