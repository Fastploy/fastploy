package middleware

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/bcrypt"

	"github.com/fastploy/fastploy/proxy/internal/config"
)

func TestMemoForgetsAfterAMinuteAndWhenFull(t *testing.T) {
	m := newMemo()
	now := time.Now()
	k := key("hash", "password")
	assert.NotEqual(t, k, key("hashp", "assword"), "parts are kept apart")

	assert.False(t, m.passed(k, now))
	m.remember(k, now)
	assert.True(t, m.passed(k, now.Add(59*time.Second)))
	assert.False(t, m.passed(k, now.Add(rememberFor)))

	for i := range maxRemembered {
		m.entries[key(strconv.Itoa(i))] = now.Add(time.Hour)
	}
	m.remember(k, now)
	assert.Len(t, m.entries, 1, "a full memo starts over")
	assert.True(t, m.passed(k, now))
}

func TestBasicAuthRemembersAPassedCheck(t *testing.T) {
	hash, err := bcrypt.GenerateFromPassword([]byte("s3cret"), bcrypt.MinCost)
	require.NoError(t, err)
	auth := NewBasicAuth([]config.Login{{Username: "team", PasswordHash: string(hash)}})
	signIn := func(username, password string) *http.Request {
		r := httptest.NewRequest(http.MethodGet, "https://app.example.com/", nil)
		r.SetBasicAuth(username, password)
		return r
	}
	now := time.Now()
	assert.False(t, auth.signedIn(httptest.NewRequest(http.MethodGet, "/", nil), now))
	assert.False(t, auth.signedIn(signIn("team", "wrong"), now))
	assert.False(t, passwords.passed(key(string(hash), "wrong"), now), "a failed check is never remembered")

	assert.True(t, auth.signedIn(signIn("team", "s3cret"), now))
	assert.True(t, passwords.passed(key(string(hash), "s3cret"), now))

	// Another hash, as after a password change, is checked again.
	other, err := bcrypt.GenerateFromPassword([]byte("changed"), bcrypt.MinCost)
	require.NoError(t, err)
	assert.False(t, NewBasicAuth([]config.Login{{Username: "team", PasswordHash: string(other)}}).signedIn(signIn("team", "s3cret"), now))
}

func TestTeamLoginRedirectsOnlyToTheHostnameOrTheControlPlane(t *testing.T) {
	login := NewTeamLogin("https://app.fastploy.com/api/route-auth/verify?app=a", "__Host-fastploy-a")
	assert.True(t, login.allowedRedirect("https://shop.example.com/orders", "shop.example.com"))
	assert.True(t, login.allowedRedirect("https://app.fastploy.com/route-auth?app=a", "shop.example.com"))
	assert.False(t, login.allowedRedirect("http://shop.example.com/orders", "shop.example.com"), "never back to plain HTTP")
	assert.False(t, login.allowedRedirect("https://evil.example.com/", "shop.example.com"))
	assert.False(t, login.allowedRedirect("//evil.example.com/", "shop.example.com"))
	assert.False(t, login.allowedRedirect("https://user@app.fastploy.com/", "shop.example.com"))
	assert.False(t, login.allowedRedirect("/relative", "shop.example.com"))
}

// controlPlaneHash is the hash the control plane's proxyProtection writes for the password "s3cret" of login-1 with
// the test secret (src/server/runtime/proxy-protection.utils.unit.spec.ts asserts the same string), so the two
// bcrypt implementations are proven to agree.
const controlPlaneHash = "$2b$10$xn49yC0KJJvyjVYk2pvEJuhFkbRRS2aYdRnN.2MjtT5NOTx0uBItu"

func TestBasicAuthAcceptsTheControlPlaneHash(t *testing.T) {
	auth := NewBasicAuth([]config.Login{{Username: "team", PasswordHash: controlPlaneHash}})
	r := httptest.NewRequest(http.MethodGet, "https://app.example.com/", nil)
	r.SetBasicAuth("team", "s3cret")
	assert.True(t, auth.signedIn(r, time.Now()))
	cost, err := bcrypt.Cost([]byte(controlPlaneHash))
	require.NoError(t, err)
	assert.Equal(t, 10, cost)
}
