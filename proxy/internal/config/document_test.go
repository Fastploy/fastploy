package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const validDocument = `{
  "revision": "r1",
  "trustedProxies": {"cloudflare": ["173.245.48.0/20", "2400:cb00::/32"]},
  "certificates": [{"id": "c1", "certFile": "/c1.crt", "keyFile": "/c1.key"}],
  "defaultCertificate": "c1",
  "blocking": {"countries": ["cn"], "addresses": ["203.0.113.0/24"]},
  "drainTimeout": "10s",
  "routes": [{
    "id": "route-1", "appId": "app-1", "host": "App.Example.com.", "pathPrefix": "api/",
    "throughCloudflare": true,
    "targets": [{"address": "10.42.1.5:3000", "serverId": "s1"}, {"address": "10.42.2.7:3000", "serverId": "s2"}],
    "healthCheck": {"path": "/up", "interval": "2s"},
    "traffic": {"allowedAddresses": ["::ffff:198.51.100.7", "2001:db8::/32"], "limit": {"average": 30, "period": "1s"}}
  }],
  "tcpRoutes": [{"id": "db-1", "appId": "app-2", "port": 5432, "host": "db.example.com", "targets": [{"address": "10.42.1.9:5432"}]}]
}`

func TestParseNormalizesAValidDocument(t *testing.T) {
	doc, err := Parse([]byte(validDocument))
	require.NoError(t, err)

	route := doc.Routes[0]
	assert.Equal(t, "app.example.com", route.Host)
	assert.Equal(t, "/api", route.PathPrefix)
	assert.Equal(t, 30, route.Traffic.Limit.Burst, "a burst defaults to the average")
	assert.Equal(t, "s2", route.Targets[1].ServerID)
	assert.Equal(t, 2*time.Second, route.HealthCheck.Interval.Or(time.Second))
	assert.Equal(t, 10*time.Second, doc.DrainTimeout.Or(DefaultDrainTimeout))
	assert.Equal(t, DefaultHealthTimeout, doc.HealthTimeout.Or(DefaultHealthTimeout))

	prefixes, err := ParsePrefixes(route.Traffic.AllowedAddresses)
	require.NoError(t, err)
	assert.Equal(t, "198.51.100.7/32", prefixes[0].String())
	assert.Equal(t, "2001:db8::/32", prefixes[1].String())
}

func TestParseRefusesInvalidDocuments(t *testing.T) {
	cases := map[string]string{
		"no revision":             `"revision": "r1"=>"revision": ""`,
		"bad trusted range":       `"173.245.48.0/20"=>"173.245.48.0/40"`,
		"bad blocked address":     `"203.0.113.0/24"=>"nope"`,
		"unknown default":         `"defaultCertificate": "c1"=>"defaultCertificate": "c2"`,
		"route without app":       `"appId": "app-1"=>"appId": ""`,
		"bad host":                `"App.Example.com."=>"bad host"`,
		"wildcard in the middle":  `"App.Example.com."=>"app.*.com"`,
		"target without port":     `"10.42.1.5:3000"=>"10.42.1.5"`,
		"duplicate target":        `"10.42.2.7:3000"=>"10.42.1.5:3000"`,
		"bad allowed address":     `"2001:db8::/32"=>"2001:db8::/999"`,
		"limit without average":   `"average": 30=>"average": 0`,
		"health path not rooted":  `"path": "/up"=>"path": "up"`,
		"bad duration":            `"drainTimeout": "10s"=>"drainTimeout": "ten"`,
		"tcp port out of range":   `"port": 5432=>"port": 70000`,
		"tcp route without host":  `"host": "db.example.com"=>"host": ""`,
		"tcp target without port": `"10.42.1.9:5432"=>"10.42.1.9"`,
		"unknown tcp protocol":    `"port": 5432=>"protocol": "smtp", "port": 5432`,
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			from, to, _ := strings.Cut(change, "=>")
			require.Contains(t, validDocument, from)
			_, err := Parse([]byte(strings.Replace(validDocument, from, to, 1)))
			assert.ErrorIs(t, err, ErrInvalid)
		})
	}
}

func TestParseRefusesTwoRoutesForOneHostAndPath(t *testing.T) {
	doc := `{"revision": "r", "routes": [
	  {"id": "a", "appId": "x", "host": "a.example.com", "pathPrefix": "/api", "targets": []},
	  {"id": "b", "appId": "y", "host": "A.example.com", "pathPrefix": "/api/", "targets": []}
	]}`
	_, err := Parse([]byte(doc))
	assert.ErrorContains(t, err, "both serve a.example.com/api")

	doc = `{"revision": "r", "routes": [
	  {"id": "a", "appId": "x", "host": "a.example.com", "targets": []},
	  {"id": "a", "appId": "y", "host": "b.example.com", "targets": []}
	]}`
	_, err = Parse([]byte(doc))
	assert.ErrorContains(t, err, `route "a" appears twice`)

	doc = `{"revision": "r", "tcpRoutes": [
	  {"id": "a", "appId": "x", "port": 5432, "host": "db.example.com", "targets": []},
	  {"id": "b", "appId": "y", "port": 5432, "host": "db.example.com", "targets": []}
	]}`
	_, err = Parse([]byte(doc))
	assert.ErrorContains(t, err, "both serve 5432/db.example.com")

	// A MySQL gate holds its port alone, whatever names the routes give.
	doc = `{"revision": "r", "tcpRoutes": [
	  {"id": "a", "appId": "x", "port": 30306, "host": "a.example.com", "targets": []},
	  {"id": "b", "appId": "y", "protocol": "mysql", "port": 30306, "host": "b.example.com", "targets": []}
	]}`
	_, err = Parse([]byte(doc))
	assert.ErrorContains(t, err, `TCP routes "a" and "b" both use port 30306`)
}

func TestParseDefaultsTCPRoutesToTLS(t *testing.T) {
	doc, err := Parse([]byte(`{"revision": "r", "tcpRoutes": [
	  {"id": "a", "appId": "x", "port": 5432, "host": "a.example.com", "targets": []},
	  {"id": "b", "appId": "y", "protocol": "mysql", "port": 30306, "host": "b.example.com", "targets": []}
	]}`))
	require.NoError(t, err)
	assert.Equal(t, ProtocolTLS, doc.TCPRoutes[0].Protocol)
	assert.Equal(t, ProtocolMySQL, doc.TCPRoutes[1].Protocol)
}

func TestSaveIsAtomicAndLoadReadsItBack(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "proxy.json")

	missing, err := Load(path)
	require.NoError(t, err)
	assert.Nil(t, missing)

	doc, err := Parse([]byte(validDocument))
	require.NoError(t, err)
	require.NoError(t, Save(path, doc))

	doc.Revision = "r2"
	require.NoError(t, Save(path, doc))

	loaded, err := Load(path)
	require.NoError(t, err)
	assert.Equal(t, "r2", loaded.Revision)
	assert.Equal(t, doc.Routes, loaded.Routes)

	// Only the document is left in the directory: no temporary files.
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	assert.Len(t, entries, 1)

	require.NoError(t, os.WriteFile(path, []byte("{"), 0o600))
	_, err = Load(path)
	assert.ErrorIs(t, err, ErrInvalid)
}

func TestParseValidatesProtection(t *testing.T) {
	const hash = "$2b$04$abcdefghijklmnopqrstuuJ6ZkKkqW4pq4R8x5OqfK1gyNfXwVGUi"
	withProtection := func(protection string) string {
		return strings.Replace(validDocument, `"throughCloudflare": true,`, `"throughCloudflare": true, "protection": `+protection+`,`, 1)
	}
	valid := map[string]string{
		"password":            `{"kind": "password", "logins": [{"username": "team", "passwordHash": "` + hash + `"}]}`,
		"password, no logins": `{"kind": "password"}`,
		"team":                `{"kind": "team", "verifyUrl": "https://app.fastploy.com/api/route-auth/verify?app=a", "cookie": "__Host-fastploy-a"}`,
	}
	for name, protection := range valid {
		t.Run(name, func(t *testing.T) {
			doc, err := Parse([]byte(withProtection(protection)))
			require.NoError(t, err)
			assert.NotNil(t, doc.Routes[0].Protection)
		})
	}
	invalid := map[string]string{
		"unknown kind":        `{"kind": "magic"}`,
		"clear-text password": `{"kind": "password", "logins": [{"username": "team", "passwordHash": "s3cret"}]}`,
		"colon in username":   `{"kind": "password", "logins": [{"username": "a:b", "passwordHash": "` + hash + `"}]}`,
		"relative verify URL": `{"kind": "team", "verifyUrl": "/api/route-auth/verify", "cookie": "c"}`,
		"other scheme":        `{"kind": "team", "verifyUrl": "ftp://app.fastploy.com/", "cookie": "c"}`,
		"bad cookie name":     `{"kind": "team", "verifyUrl": "https://app.fastploy.com/", "cookie": "a;b"}`,
	}
	for name, protection := range invalid {
		t.Run(name, func(t *testing.T) {
			_, err := Parse([]byte(withProtection(protection)))
			assert.ErrorIs(t, err, ErrInvalid)
		})
	}
}
