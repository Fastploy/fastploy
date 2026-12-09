package gateway

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
)

type challengeVector struct {
	GatewayKey string `json:"gatewayKey"`
	Expiry     int64  `json:"expiry"`
	Random     string `json:"random"`
	Challenge  string `json:"challenge"`
}

// loadChallengeVector reads the challenge both the gateway and the API are held to.
func loadChallengeVector(t *testing.T) challengeVector {
	t.Helper()
	data, err := os.ReadFile("../../protocol/v1/testdata/vectors/signatures.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Challenge challengeVector `json:"challenge"`
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	return vectors.Challenge
}

func TestChallengeMatchesTheSharedVector(t *testing.T) {
	v := loadChallengeVector(t)
	random, err := b64.DecodeString(v.Random)
	if err != nil {
		t.Fatal(err)
	}
	if got := challengeWith([]byte(v.GatewayKey), v.Expiry, random); got != v.Challenge {
		t.Fatalf("challenge %s, want %s", got, v.Challenge)
	}
	if err := verifyChallenge([]byte(v.GatewayKey), v.Challenge, time.Unix(v.Expiry-60, 0)); err != nil {
		t.Fatalf("the vector at its issue: %v", err)
	}
}

func TestChallengeIsValidForSixtySecondsOnly(t *testing.T) {
	key := []byte(strings.Repeat("k", 32))
	issued := time.Unix(1_764_583_200, 0)
	challenge, err := issueChallenge(key, issued)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		at time.Duration
		ok bool
	}{
		{0, true},
		{59 * time.Second, true},
		{60 * time.Second, true},
		{61 * time.Second, false},
		{10 * time.Minute, false},
		// A verifying gateway whose clock runs up to 30 seconds behind the issuer still accepts it.
		{-30 * time.Second, true},
		{-31 * time.Second, false},
	} {
		err := verifyChallenge(key, challenge, issued.Add(tc.at))
		if (err == nil) != tc.ok {
			t.Fatalf("at %s: err %v, want ok=%v", tc.at, err, tc.ok)
		}
	}
}

func TestEveryChallengeIsDifferent(t *testing.T) {
	key := []byte(strings.Repeat("k", 32))
	seen := map[string]bool{}
	for range 100 {
		challenge, err := issueChallenge(key, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if seen[challenge] {
			t.Fatalf("challenge %s issued twice", challenge)
		}
		seen[challenge] = true
	}
}

func TestForgedChallengesAreRefused(t *testing.T) {
	v := loadChallengeVector(t)
	key := []byte(v.GatewayKey)
	now := time.Unix(v.Expiry-30, 0)
	raw, err := b64.DecodeString(v.Challenge)
	if err != nil {
		t.Fatal(err)
	}
	flip := func(index int) string {
		forged := append([]byte(nil), raw...)
		forged[index] ^= 0x01
		return b64.EncodeToString(forged)
	}
	random, _ := b64.DecodeString(v.Random)
	forgeries := map[string]string{
		"another key":           challengeWith([]byte(strings.Repeat("x", 36)), v.Expiry, random),
		"a later expiry":        flip(7),
		"another random":        flip(10),
		"another MAC":           flip(len(raw) - 1),
		"a MAC without a label": b64.EncodeToString(append(append([]byte(nil), raw[:24]...), macWithoutLabel(key, raw[:24])...)),
		"one byte short":        b64.EncodeToString(raw[:len(raw)-1]),
		"one byte long":         b64.EncodeToString(append(append([]byte(nil), raw...), 0)),
		"padded":                v.Challenge + "=",
		"standard base64":       strings.NewReplacer("-", "+", "_", "/").Replace(v.Challenge),
		"empty":                 "",
		// The last character carries two bits the decoder ignores; another spelling of the same bytes is refused.
		"a second spelling": v.Challenge[:len(v.Challenge)-1] + string(v.Challenge[len(v.Challenge)-1]+1),
	}
	for name, forged := range forgeries {
		if forged == v.Challenge {
			t.Fatalf("%s: the forgery is the challenge itself", name)
		}
		if err := verifyChallenge(key, forged, now); err != errChallenge {
			t.Fatalf("%s: %q accepted (err %v)", name, forged, err)
		}
	}
	if err := verifyChallenge(key, v.Challenge, now); err != nil {
		t.Fatalf("the genuine challenge: %v", err)
	}
}

func TestAChallengeMadeToLastLongerIsRefused(t *testing.T) {
	key := []byte(strings.Repeat("k", 32))
	now := time.Unix(1_764_583_200, 0)
	random := make([]byte, challengeRandom)
	// Only the key holder can make one, but a challenge never lasts more than its minute and the clock's margin.
	if err := verifyChallenge(key, challengeWith(key, now.Add(91*time.Second).Unix(), random), now); err == nil {
		t.Fatal("a challenge valid for 91 seconds was accepted")
	}
	if err := verifyChallenge(key, challengeWith(key, now.Add(90*time.Second).Unix(), random), now); err != nil {
		t.Fatalf("a challenge from a gateway 30 seconds ahead: %v", err)
	}
}

func macWithoutLabel(key, head []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(head)
	return mac.Sum(nil)
}
