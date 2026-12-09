package middleware

import (
	"crypto/subtle"
	"net/http"
	"time"

	"golang.org/x/crypto/bcrypt"

	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/pages"
)

// passwords remembers the logins whose bcrypt check passed, by the hash and the password given, so a page and its
// assets cost one comparison a minute instead of one each. A changed password has another hash, so it is checked
// again at once.
var passwords = newMemo()

// BasicAuth is an App's password protection: the browser asks for one of its logins.
type BasicAuth struct {
	logins []config.Login
}

func NewBasicAuth(logins []config.Login) *BasicAuth {
	return &BasicAuth{logins: logins}
}

// Wrap lets through a request with one of the logins, and answers any other with 401 and the browser's prompt.
func (b *BasicAuth) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !b.signedIn(r, time.Now()) {
			w.Header().Set("WWW-Authenticate", `Basic realm="Protected", charset="UTF-8"`)
			pages.SetErrorResponse(w, r, http.StatusUnauthorized, nil)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (b *BasicAuth) signedIn(r *http.Request, now time.Time) bool {
	username, password, ok := r.BasicAuth()
	if !ok {
		return false
	}
	for _, login := range b.logins {
		if subtle.ConstantTimeCompare([]byte(login.Username), []byte(username)) != 1 {
			continue
		}
		check := key(login.PasswordHash, password)
		if passwords.passed(check, now) {
			return true
		}
		if bcrypt.CompareHashAndPassword([]byte(login.PasswordHash), []byte(password)) == nil {
			passwords.remember(check, now)
			return true
		}
	}
	return false
}
