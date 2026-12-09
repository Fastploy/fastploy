package certs

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/fastploy/fastploy/proxy/internal/config"
	"github.com/fastploy/fastploy/proxy/internal/testcert"
)

func TestStoreChoosesExactThenWildcardThenDefault(t *testing.T) {
	dir := t.TempDir()
	exactCert, exactKey := testcert.Write(t, dir, "exact", "app.example.com")
	wildCert, wildKey := testcert.Write(t, dir, "wild", "*.example.com", "example.com")
	defCert, defKey := testcert.Write(t, dir, "compute", "*.c1.fastploy.app")

	doc := &config.Document{
		Certificates: []config.Certificate{
			{ID: "exact", CertFile: exactCert, KeyFile: exactKey},
			{ID: "wild", CertFile: wildCert, KeyFile: wildKey},
			{ID: "compute", CertFile: defCert, KeyFile: defKey},
		},
		DefaultCertificate: "compute",
		Routes: []config.Route{
			{Host: "app.example.com"}, {Host: "shop.customer.com"}, {Host: "*.preview.customer.com"},
		},
	}
	store, err := Load(doc, true)
	require.NoError(t, err)

	name := func(serverName string) string {
		t.Helper()
		certificate, err := store.Get(serverName)
		require.NoError(t, err, serverName)
		return certificate.Leaf.DNSNames[0]
	}

	assert.Equal(t, "app.example.com", name("app.example.com"))
	assert.Equal(t, "app.example.com", name("APP.example.com."))
	assert.Equal(t, "*.example.com", name("api.example.com"))
	assert.Equal(t, "*.example.com", name("example.com"))
	assert.Equal(t, "*.c1.fastploy.app", name("web.c1.fastploy.app"))
	// Names no route serves, or no name at all, get the Compute's default.
	assert.Equal(t, "*.c1.fastploy.app", name("unknown.org"))
	assert.Equal(t, "*.c1.fastploy.app", name(""))
	// A wildcard covers one label only.
	assert.Equal(t, "*.c1.fastploy.app", name("deep.api.example.com"))

	// A routed name without its own certificate is never answered with another one.
	_, err = store.Get("shop.customer.com")
	assert.ErrorIs(t, err, ErrNoCertificate)
	_, err = store.Get("pr-1.preview.customer.com")
	assert.ErrorIs(t, err, ErrNoCertificate)

	assert.True(t, store.Covers("app.example.com"))
	assert.True(t, store.Covers("web.c1.fastploy.app"))
	assert.False(t, store.Covers("shop.customer.com"))
}

func TestStoreWithoutDefault(t *testing.T) {
	store, err := Load(&config.Document{}, true)
	require.NoError(t, err)

	_, err = store.Get("anything.org")
	assert.ErrorIs(t, err, ErrUnknownName)
}

func TestLoadIsStrictOnlyWhenAsked(t *testing.T) {
	dir := t.TempDir()
	certFile, keyFile := testcert.Write(t, dir, "ok", "ok.example.com")
	doc := &config.Document{Certificates: []config.Certificate{
		{ID: "ok", CertFile: certFile, KeyFile: keyFile},
		{ID: "missing", CertFile: dir + "/missing.crt", KeyFile: dir + "/missing.key"},
	}}

	_, err := Load(doc, true)
	assert.ErrorContains(t, err, `certificate "missing"`)

	store, err := Load(doc, false)
	require.NoError(t, err)
	assert.True(t, store.Covers("ok.example.com"))
}
