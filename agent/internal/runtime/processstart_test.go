package runtime

import (
	"testing"
	"time"
)

func TestAProcessAgeIsReadPastANameWithSpacesAndParentheses(t *testing.T) {
	stat := "4242 (tini (x) y) S 1 4242 4242 0 -1 4194560 311 0 0 0 1 2 0 0 20 0 1 0 6000 2318336 191 18446744073709551615 1 1"
	age, err := processAge(stat, 90*time.Second)
	if err != nil || age != 30*time.Second {
		t.Fatalf("age %v, %v", age, err)
	}
	for _, broken := range []string{"", "4242 (tini) S 1", "4242 (tini) S 1 4242 4242 0 -1 4194560 311 0 0 0 1 2 0 0 20 0 1 0 soon"} {
		if _, err := processAge(broken, time.Minute); err == nil {
			t.Fatalf("%q has an age", broken)
		}
	}
}
