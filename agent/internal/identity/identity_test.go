package identity

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// vectors are protocol 1's signatures by one fixed test identity. src/server/compute/agent-identity.utils.unit.spec.ts
// verifies the same file, so the Agent's signatures and the control plane's checks cannot drift apart.
type vectors struct {
	Identity struct {
		Seed, IdentityKey, SealingSecret, SealingKey string
	}
	Enrollment struct{ SetupCode, Message, Proof string }
	SealingKey struct{ Message, Signature string }
	Request    struct {
		Host                                    string
		ServerID                                string `json:"serverId"`
		Method, PathQuery, Nonce, Body, Message string
		Timestamp                               int64
		Authorization                           string
	}
	Targets  struct{ Accepted, Refused []string }
	Headers  struct{ Accepted, Refused []string }
	WeakKeys []string
	Session  struct {
		Challenge string
		ServerID  string `json:"serverId"`
		Hello     string
		Message   string
		Signature string
	}
}

func loadVectors(t *testing.T) (vectors, *Identity) {
	t.Helper()
	data, err := os.ReadFile("../../protocol/v1/testdata/vectors/signatures.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	seed, err := hex.DecodeString(v.Identity.Seed)
	if err != nil {
		t.Fatal(err)
	}
	sealing, err := age.ParseX25519Identity(v.Identity.SealingSecret)
	if err != nil {
		t.Fatal(err)
	}
	return v, &Identity{signing: ed25519.NewKeyFromSeed(seed), sealing: sealing}
}

func TestSignsTheSharedVectors(t *testing.T) {
	v, id := loadVectors(t)
	if id.IdentityKey() != v.Identity.IdentityKey || id.SealingKey() != v.Identity.SealingKey {
		t.Fatalf("keys %s %s differ from the vectors", id.IdentityKey(), id.SealingKey())
	}
	checks := []struct{ name, gotMessage, wantMessage, got, want string }{
		{"enrollment", string(EnrollmentMessage(v.Enrollment.SetupCode, id.IdentityKey(), id.SealingKey())),
			v.Enrollment.Message, id.EnrollmentProof(v.Enrollment.SetupCode), v.Enrollment.Proof},
		{"sealing key", string(SealingKeyMessage(id.IdentityKey(), id.SealingKey())), v.SealingKey.Message,
			id.SealingKeySignature(), v.SealingKey.Signature},
		{"request", string(mustRequestMessage(t, vectorRequest(v), v.Request.Timestamp, v.Request.Nonce)),
			v.Request.Message,
			mustSignWith(t, id, vectorRequest(v), v.Request.Timestamp, v.Request.Nonce),
			v.Request.Authorization},
		{"session", string(SessionMessage(v.Session.Challenge, v.Session.ServerID, []byte(v.Session.Hello))), v.Session.Message,
			id.SessionSignature(v.Session.Challenge, v.Session.ServerID, []byte(v.Session.Hello)), v.Session.Signature},
	}
	for _, check := range checks {
		if check.gotMessage != check.wantMessage {
			t.Errorf("%s message:\n got %q\nwant %q", check.name, check.gotMessage, check.wantMessage)
		}
		if check.got != check.want {
			t.Errorf("%s signature:\n got %s\nwant %s", check.name, check.got, check.want)
		}
	}
}

func mustDecode(t *testing.T, text string) []byte {
	t.Helper()
	raw, err := b64.DecodeString(text)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func vectorRequest(v vectors) SignedRequest {
	return SignedRequest{Host: v.Request.Host, ServerID: v.Request.ServerID, Method: v.Request.Method,
		Target: v.Request.PathQuery, Body: []byte(v.Request.Body)}
}

func mustRequestMessage(t *testing.T, request SignedRequest, timestamp int64, nonce string) []byte {
	t.Helper()
	message, err := RequestMessage(request, timestamp, nonce)
	if err != nil {
		t.Fatal(err)
	}
	return message
}

func mustSignWith(t *testing.T, id *Identity, request SignedRequest, timestamp int64, nonce string) string {
	t.Helper()
	header, err := id.signRequestWith(request, timestamp, nonce)
	if err != nil {
		t.Fatal(err)
	}
	return header
}

// A request is signed and checked over its target exactly as sent, so a target that a URL parser would rewrite,
// such as one with a ".." segment, is refused before it is signed.
func TestSignsOnlyATargetNoParserRewrites(t *testing.T) {
	v, id := loadVectors(t)
	for _, target := range v.Targets.Accepted {
		if err := ValidateTarget(target); err != nil {
			t.Errorf("refused %q: %v", target, err)
		}
	}
	for _, target := range v.Targets.Refused {
		if err := ValidateTarget(target); err == nil {
			t.Errorf("accepted %q", target)
		}
		request := vectorRequest(v)
		request.Target = target
		if _, err := id.SignRequest(request, time.Now()); err == nil {
			t.Errorf("signed %q", target)
		}
	}
}

func TestParsesOnlyTheExactSignedRequestHeader(t *testing.T) {
	v, _ := loadVectors(t)
	for _, header := range v.Headers.Accepted {
		if _, err := ParseAuthorization(header); err != nil {
			t.Errorf("refused %q: %v", header, err)
		}
	}
	for _, header := range v.Headers.Refused {
		if _, err := ParseAuthorization(header); err == nil {
			t.Errorf("accepted %q", header)
		}
	}
	parsed, err := ParseAuthorization(v.Request.Authorization)
	if err != nil || parsed.ServerID != v.Request.ServerID || parsed.Timestamp != v.Request.Timestamp || parsed.Nonce != v.Request.Nonce {
		t.Fatalf("parsed %+v, %v", parsed, err)
	}
}

func TestRequestHostIsTheAgentsHostAsAddressed(t *testing.T) {
	for url, want := range map[string]string{
		"https://Agents.Fastploy.App":           "agents.fastploy.app",
		"https://agents.fastploy.app:443/":      "agents.fastploy.app",
		"https://agents.fastploy.app:8443":      "agents.fastploy.app:8443",
		"http://127.0.0.1:3000/api/agent":       "127.0.0.1:3000",
		"http://localhost:80":                   "localhost",
		"https://agents.fastploy.app/api/agent": "agents.fastploy.app",
	} {
		if got, err := RequestHost(url); err != nil || got != want {
			t.Errorf("%s: got %q, %v; want %q", url, got, err, want)
		}
	}
	for _, url := range []string{"", "agents.fastploy.app", "ftp://agents.fastploy.app", "https://user@agents.fastploy.app"} {
		if _, err := RequestHost(url); err == nil {
			t.Errorf("accepted %q", url)
		}
	}
}

func TestParseIdentityKeyRefusesSmallOrderPoints(t *testing.T) {
	v, id := loadVectors(t)
	if len(v.WeakKeys) == 0 {
		t.Fatal("no weak keys in the vectors")
	}
	for _, key := range v.WeakKeys {
		if _, err := ParseIdentityKey(key); err == nil {
			t.Errorf("accepted weak key %s", key)
		}
	}
	if _, err := ParseIdentityKey(id.IdentityKey()); err != nil {
		t.Fatal(err)
	}
}

// The enrollment fixture of protocol 1 carries a real proof, so the control plane's check of it is a real one.
func TestEnrollmentFixtureCarriesAProofThatVerifies(t *testing.T) {
	data, err := os.ReadFile("../../protocol/v1/testdata/enroll.request.json")
	if err != nil {
		t.Fatal(err)
	}
	var request v1.EnrollRequest
	if err := v1.Decode(data, &request); err != nil {
		t.Fatal(err)
	}
	if err := Verify(request.IdentityKey, EnrollmentMessage(request.SetupCode, request.IdentityKey, request.SealingKey), request.Proof); err != nil {
		t.Fatal(err)
	}
	if err := VerifySealingKey(request.IdentityKey, request.SealingKey, request.SealingKeySignature); err != nil {
		t.Fatal(err)
	}
}

func TestVerifyRefusesEveryOtherSignature(t *testing.T) {
	v, id := loadVectors(t)
	other, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	message := []byte(v.Enrollment.Message)
	for name, check := range map[string]func() error{
		"another key's signature": func() error { return Verify(id.IdentityKey(), message, other.sign(message)) },
		"the signature of another code": func() error {
			return Verify(id.IdentityKey(), EnrollmentMessage("FP-AAAA-BBBB-CCCC-DDDD", id.IdentityKey(), id.SealingKey()), v.Enrollment.Proof)
		},
		"a sealing key of another Server": func() error {
			return VerifySealingKey(id.IdentityKey(), other.SealingKey(), v.SealingKey.Signature)
		},
		"a signature of another purpose": func() error {
			return Verify(id.IdentityKey(), SealingKeyMessage(id.IdentityKey(), id.SealingKey()), v.Enrollment.Proof)
		},
		"a truncated signature": func() error { return Verify(id.IdentityKey(), message, v.Enrollment.Proof[:80]) },
		"padded base64":         func() error { return Verify(id.IdentityKey(), message, v.Enrollment.Proof+"==") },
		"another spelling of the signature": func() error {
			// The last character carries 4 unused bits: flipping one spells the same bytes another way.
			last := v.Enrollment.Proof[len(v.Enrollment.Proof)-1]
			const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
			respelled := v.Enrollment.Proof[:len(v.Enrollment.Proof)-1] + string(alphabet[strings.IndexByte(alphabet, last)^1])
			if raw, _ := b64.DecodeString(respelled); !bytes.Equal(raw, mustDecode(t, v.Enrollment.Proof)) {
				t.Fatal("the respelled signature holds other bytes")
			}
			return Verify(id.IdentityKey(), message, respelled)
		},
		"no signature": func() error { return Verify(id.IdentityKey(), message, "") },
	} {
		t.Run(name, func(t *testing.T) {
			if err := check(); !errors.Is(err, ErrBadSignature) {
				t.Fatalf("got %v, want ErrBadSignature", err)
			}
		})
	}
	for _, key := range []string{"", "ed25519:", "ed25519:AAAA", "x25519:" + strings.TrimPrefix(id.IdentityKey(), "ed25519:"), id.IdentityKey() + "A"} {
		if _, err := ParseIdentityKey(key); err == nil {
			t.Errorf("parsed identity key %q", key)
		}
	}
}

func TestSealsToTheSealingKeyOnly(t *testing.T) {
	id, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	other, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	token := []byte("K10a5bc0de4f00d::server:0123456789abcdef")
	sealed, err := Seal(id.SealingKey(), token)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(sealed), string(token)) {
		t.Fatal("the sealed token contains the token")
	}
	opened, err := id.Open(sealed)
	if err != nil || string(opened) != string(token) {
		t.Fatalf("opened %q, %v", opened, err)
	}
	if _, err := other.Open(sealed); err == nil {
		t.Fatal("another Server opened the token")
	}
	tampered := append([]byte(nil), sealed...)
	tampered[len(tampered)-1] ^= 1
	if _, err := id.Open(tampered); err == nil {
		t.Fatal("opened a tampered token")
	}
	if _, err := Seal(id.IdentityKey(), token); err == nil {
		t.Fatal("sealed to an identity key")
	}
}

// The control plane seals certificate keys and other secrets itself (src/server/compute/age-seal.utils.ts): what it
// sealed to the vectors' sealing key opens here.
func TestOpensWhatTheControlPlaneSealed(t *testing.T) {
	_, id := loadVectors(t)
	data, err := os.ReadFile("../../protocol/v1/testdata/vectors/sealed.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct{ Plaintext, Sealed string }
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	sealed, err := base64.StdEncoding.DecodeString(fixture.Sealed)
	if err != nil {
		t.Fatal(err)
	}
	opened, err := id.Open(sealed)
	if err != nil || string(opened) != fixture.Plaintext {
		t.Fatalf("opened %q, %v", opened, err)
	}
}

func TestSignedRequestsCarryAFreshNonce(t *testing.T) {
	id, err := Generate()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1764583200, 0)
	request := SignedRequest{Host: "agents.fastploy.test", ServerID: "server-1", Method: "GET", Target: "/v1/releases/0.8.0/release.json"}
	first, err := id.SignRequest(request, now)
	if err != nil {
		t.Fatal(err)
	}
	second, _ := id.SignRequest(request, now)
	if first == second {
		t.Fatal("two signed requests carried the same nonce")
	}
	var server, nonce, signature string
	var ts int64
	if _, err := fmt.Sscanf(strings.NewReplacer(",", " ", "=", " ").Replace(strings.TrimPrefix(first, AuthorizationScheme+" ")),
		"server %s ts %d nonce %s sig %s", &server, &ts, &nonce, &signature); err != nil {
		t.Fatalf("%s: %v", first, err)
	}
	if server != "server-1" || ts != now.Unix() || len(nonce) != 22 {
		t.Fatalf("header %s", first)
	}
	if err := Verify(id.IdentityKey(), mustRequestMessage(t, request, ts, nonce), signature); err != nil {
		t.Fatal(err)
	}
}

func TestSavesKeysOnceAndPrivately(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "identity")
	id, created, err := LoadOrCreate(directory)
	if err != nil || !created {
		t.Fatalf("created %v, %v", created, err)
	}
	for _, name := range []string{signingKeyFile, sealingKeyFile} {
		info, err := os.Stat(filepath.Join(directory, name))
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("%s: %v %v", name, info.Mode(), err)
		}
	}
	if info, _ := os.Stat(directory); info.Mode().Perm() != 0o700 {
		t.Fatalf("directory mode %v", info.Mode())
	}
	again, created, err := LoadOrCreate(directory)
	if err != nil || created || again.IdentityKey() != id.IdentityKey() || again.SealingKey() != id.SealingKey() {
		t.Fatalf("reloaded %v created %v: %v", again, created, err)
	}
	other, _ := Generate()
	if err := other.Save(directory); err == nil {
		t.Fatal("replaced the Server's keys")
	}
	if reloaded, _ := Load(directory); reloaded.IdentityKey() != id.IdentityKey() {
		t.Fatal("the keys changed")
	}
	entries, _ := os.ReadDir(directory)
	if len(entries) != 2 {
		t.Fatalf("left %d files: %v", len(entries), entries)
	}
}

func TestLoadRefusesKeysOthersCouldReadOrReplace(t *testing.T) {
	if _, err := Load(filepath.Join(t.TempDir(), "identity")); !errors.Is(err, ErrNoIdentity) {
		t.Fatalf("got %v, want ErrNoIdentity", err)
	}
	for name, spoil := range map[string]func(directory string) error{
		"a key others can read": func(directory string) error {
			return os.Chmod(filepath.Join(directory, signingKeyFile), 0o640)
		},
		"a directory others can enter": func(directory string) error { return os.Chmod(directory, 0o750) },
		"a key that is a symbolic link": func(directory string) error {
			elsewhere := filepath.Join(t.TempDir(), "key")
			if err := os.Rename(filepath.Join(directory, sealingKeyFile), elsewhere); err != nil {
				return err
			}
			return os.Symlink(elsewhere, filepath.Join(directory, sealingKeyFile))
		},
	} {
		t.Run(name, func(t *testing.T) {
			directory := filepath.Join(t.TempDir(), "identity")
			if _, _, err := LoadOrCreate(directory); err != nil {
				t.Fatal(err)
			}
			if err := spoil(directory); err != nil {
				t.Fatal(err)
			}
			if _, err := Load(directory); err == nil || errors.Is(err, ErrNoIdentity) {
				t.Fatalf("got %v", err)
			}
			if _, _, err := LoadOrCreate(directory); err == nil {
				t.Fatal("made new keys over the old ones")
			}
		})
	}
	t.Run("a directory that is a symbolic link", func(t *testing.T) {
		real := filepath.Join(t.TempDir(), "identity")
		if _, _, err := LoadOrCreate(real); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(t.TempDir(), "identity")
		if err := os.Symlink(real, link); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(link); err == nil {
			t.Fatal("loaded keys through a symbolic link")
		}
	})
}

// Both keys appear together or not at all: a crash while saving leaves only a temporary directory, which the next
// start removes, never one key without the other.
func TestSavesBothKeysAtOnce(t *testing.T) {
	parent := t.TempDir()
	directory := filepath.Join(parent, "identity")
	leftover := filepath.Join(parent, ".identity-12345")
	if err := os.Mkdir(leftover, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(leftover, signingKeyFile), []byte("half"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, created, err := LoadOrCreate(directory); err != nil || !created {
		t.Fatalf("created %v: %v", created, err)
	}
	if _, err := os.Stat(leftover); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the half-written directory is still there: %v", err)
	}
	entries, _ := os.ReadDir(parent)
	if len(entries) != 1 || entries[0].Name() != "identity" {
		t.Fatalf("left %v", entries)
	}
	// A directory holding one key only is not an identity, and is never completed with a new second key.
	half := filepath.Join(parent, "half")
	if err := os.Mkdir(half, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(half, signingKeyFile), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := LoadOrCreate(half); err == nil {
		t.Fatal("completed a directory holding one key")
	}
}

func TestNeverPrintsItsPrivateKeys(t *testing.T) {
	v, id := loadVectors(t)
	for _, format := range []string{"%v", "%+v", "%#v", "%s"} {
		printed := fmt.Sprintf(format, id)
		if strings.Contains(printed, "AGE-SECRET-KEY") || strings.Contains(printed, v.Identity.Seed) ||
			strings.Contains(printed, hex.EncodeToString(id.signing)) {
			t.Fatalf("%s printed a private key: %s", format, printed)
		}
		if !strings.Contains(printed, id.IdentityKey()) {
			t.Fatalf("%s printed %s", format, printed)
		}
	}
}
