package release

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
)

func signed(t *testing.T, manifest string) (Keys, string, string) {
	t.Helper()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return Keys{public}, base64.StdEncoding.EncodeToString([]byte(manifest)),
		base64.StdEncoding.EncodeToString(ed25519.Sign(private, []byte(manifest)))
}

const sha = "c9b6741bedeb8efb2de410ac471b80eb2fb9286df430d4d03ab1c7cb4408e2e5"

func TestVerifyReadsOnlyAReleaseTheKeySigned(t *testing.T) {
	manifest := `{"version":"0.62.0","artifacts":{"fastploy-agent-linux-amd64":{"component":"compute","architecture":"amd64",` +
		`"version":"0.62.0","sha256":"` + sha + `","size":10,"sourceSha":"x"}},"bundle":{"version":"0.62.0","sha256":"` + sha + `"}}`
	keys, encoded, signature := signed(t, manifest)
	release, raw, err := keys.Verify(encoded, signature)
	if err != nil || string(raw) != manifest || release.Version != "0.62.0" {
		t.Fatalf("%+v %v", release, err)
	}
	if _, err := release.Agent("amd64", "0.62.0", sha, 10); err != nil {
		t.Fatal(err)
	}
	if _, err := release.PinnedBundle("0.62.0"); err != nil {
		t.Fatal(err)
	}
	for name, check := range map[string]func() error{
		"another size":   func() error { _, err := release.Agent("amd64", "0.62.0", sha, 11); return err },
		"another arch":   func() error { _, err := release.Agent("arm64", "0.62.0", sha, 10); return err },
		"another bundle": func() error { _, err := release.PinnedBundle("0.63.0"); return err },
		"unsigned":       func() error { _, _, err := keys.Verify(encoded, ""); return err },
		"not base64":     func() error { _, _, err := keys.Verify("%%", signature); return err },
		"another key":    func() error { _, _, err := Trusted().Verify(encoded, signature); return err },
		"another release": func() error {
			_, _, err := keys.Verify(base64.StdEncoding.EncodeToString([]byte(manifest+" ")), signature)
			return err
		},
	} {
		if err := check(); !errors.Is(err, ErrUntrusted) {
			t.Errorf("%s: %v", name, err)
		}
	}
	keys, encoded, signature = signed(t, `{"version":"v1"}`)
	if _, _, err := keys.Verify(encoded, signature); err == nil || !strings.Contains(err.Error(), "cannot be read") {
		t.Fatalf("read a release without a version: %v", err)
	}
	if _, err := (Manifest{}).PinnedBundle(""); err == nil {
		t.Fatal("a release without a bundle pins one")
	}
	// A bundle version names a directory on the Server, so a signed release that pins a path pins nothing.
	for _, version := range []string{"../x", "0.62.0/../../etc", "v0.62.0", ""} {
		pinned := Manifest{Bundle: &BundlePin{Version: version, SHA256: sha}}
		if _, err := pinned.PinnedBundle(version); !errors.Is(err, ErrUntrusted) {
			t.Errorf("%q: %v", version, err)
		}
	}
}

func TestTrustedHoldsTheReleaseKeyAndADrillBuildsOwn(t *testing.T) {
	if len(Trusted()) != len(publicKeys) {
		t.Fatalf("trusts %d keys", len(Trusted()))
	}
	public, _, _ := ed25519.GenerateKey(rand.Reader)
	drillPublicKey = base64.StdEncoding.EncodeToString(public)
	t.Cleanup(func() { drillPublicKey = "" })
	if keys := Trusted(); len(keys) != len(publicKeys)+1 || !keys[len(keys)-1].Equal(public) {
		t.Fatal("the drill key is not trusted")
	}
}

func TestCompareOrdersVersionsByNumber(t *testing.T) {
	for _, c := range []struct {
		a, b  string
		order int
		ok    bool
	}{{"0.9.0", "0.10.0", -1, true}, {"1.0.0", "0.99.99", 1, true}, {"v0.8.0", "0.8.0", 0, true}, {"dev", "0.8.0", 0, false}} {
		if order, ok := Compare(c.a, c.b); order != c.order || ok != c.ok {
			t.Errorf("Compare(%s, %s) = %d %v", c.a, c.b, order, ok)
		}
	}
}
