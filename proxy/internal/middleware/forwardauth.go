package middleware

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/pages"
)

// verifyTimeout bounds one question to the control plane; a control plane that does not answer refuses the
// request instead of letting it through.
const verifyTimeout = 10 * time.Second

// verifyClient asks the control plane and never follows its redirects: they are for the visitor.
var verifyClient = &http.Client{
	Timeout:       verifyTimeout,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// sessions remembers the login cookies the control plane let through, per verify address and hostname.
var sessions = newMemo()

// TeamLogin is an App's team login: the control plane decides about every request from its login cookie
// alone. It answers 2xx to let the request through; any other answer, such as the redirect to sign in or the one
// that sets the cookie, goes back to the visitor.
type TeamLogin struct {
	verify *url.URL
	cookie string
}

// NewTeamLogin asks verifyURL, sending only the cookie named cookie. The document was validated, so the address
// parses.
func NewTeamLogin(verifyURL, cookie string) *TeamLogin {
	verify, _ := url.Parse(verifyURL)
	return &TeamLogin{verify: verify, cookie: cookie}
}

func (t *TeamLogin) Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := requestHostname(r)
		cookie := ""
		if c, err := r.Cookie(t.cookie); err == nil {
			cookie = c.Value
		}
		session := key(t.verify.String(), host, cookie)
		if cookie != "" && sessions.passed(session, time.Now()) && !handOff(r) {
			next.ServeHTTP(w, r)
			return
		}

		answer, err := t.ask(r.Context(), r, host, cookie)
		if err != nil {
			slog.Warn("Team login could not be verified", "host", host, "error", err)
			pages.SetErrorResponse(w, r, http.StatusBadGateway, nil)
			return
		}
		defer answer.Body.Close()
		io.Copy(io.Discard, io.LimitReader(answer.Body, 64<<10))

		if answer.StatusCode >= 200 && answer.StatusCode < 300 {
			if cookie != "" {
				sessions.remember(session, time.Now())
			}
			next.ServeHTTP(w, r)
			return
		}
		t.refuse(w, r, host, answer)
	})
}

// ask is the control plane's verdict about the request: its hostname and address as the proxy received them, so a
// visitor cannot choose them, and only the login cookie.
func (t *TeamLogin) ask(ctx context.Context, r *http.Request, host, cookie string) (*http.Response, error) {
	ctx, cancel := context.WithTimeout(ctx, verifyTimeout)
	question, err := http.NewRequestWithContext(ctx, http.MethodGet, t.verify.String(), nil)
	if err != nil {
		cancel()
		return nil, err
	}
	question.Header.Set("X-Forwarded-Host", host)
	question.Header.Set("X-Forwarded-Uri", r.URL.RequestURI())
	question.Header.Set("X-Forwarded-Proto", "https")
	question.Header.Set("X-Forwarded-Method", r.Method)
	if cookie != "" {
		question.AddCookie(&http.Cookie{Name: t.cookie, Value: cookie})
	}
	answer, err := verifyClient.Do(question)
	if err != nil {
		cancel()
		return nil, err
	}
	answer.Body = cancelOnClose{answer.Body, cancel}
	return answer, nil
}

// refuse passes the control plane's answer to the visitor: its status, and the redirect and cookie it sets. A
// redirect anywhere but the request's own hostname or the control plane is refused, so team login is never an
// open redirect.
func (t *TeamLogin) refuse(w http.ResponseWriter, r *http.Request, host string, answer *http.Response) {
	location := answer.Header.Get("Location")
	if location == "" {
		pages.SetErrorResponse(w, r, answer.StatusCode, nil)
		return
	}
	if !t.allowedRedirect(location, host) {
		slog.Warn("Team login answered with a redirect elsewhere", "host", host, "location", location)
		pages.SetErrorResponse(w, r, http.StatusBadGateway, nil)
		return
	}
	header := w.Header()
	header.Set("Location", location)
	header.Set("Cache-Control", "no-store")
	for _, cookie := range answer.Header.Values("Set-Cookie") {
		header.Add("Set-Cookie", cookie)
	}
	w.WriteHeader(answer.StatusCode)
}

func (t *TeamLogin) allowedRedirect(location, host string) bool {
	target, err := url.Parse(location)
	if err != nil || target.User != nil {
		return false
	}
	if target.Scheme == "https" && strings.EqualFold(target.Hostname(), host) {
		return true
	}
	return target.Scheme == t.verify.Scheme && strings.EqualFold(target.Host, t.verify.Host)
}

// handOff reports a request that carries team login's one-time hand-off, which the control plane swaps for a cookie.
func handOff(r *http.Request) bool {
	return r.URL.Query().Has("fastploy_token")
}

// requestHostname is the request's hostname, without a port, as routing matched it.
func requestHostname(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.Host)
	if err != nil {
		host = r.Host
	}
	return strings.ToLower(host)
}

type cancelOnClose struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c cancelOnClose) Close() error {
	defer c.cancel()
	return c.ReadCloser.Close()
}
