package runtime

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// checker answers as a runtime would: containerd's answers in turn, then the privilege drop's.
type checker struct {
	answers []error
	drop    error
	asked   int
	init    string
}

func (c *checker) Healthy(context.Context) error {
	c.asked++
	if len(c.answers) == 0 {
		return nil
	}
	answer := c.answers[0]
	c.answers = c.answers[1:]
	return answer
}

func (c *checker) CheckPrivilegeDrop(_ context.Context, init string) error {
	c.init = init
	return c.drop
}

func TestRuntimeCheck(t *testing.T) {
	refused := errors.New("connection refused")
	tests := []struct {
		name    string
		runtime *checker
		want    string
	}{
		{name: "passes once containerd answers after a restart",
			runtime: &checker{answers: []error{refused, refused}}},
		{name: "fails when a container cannot drop its privileges",
			runtime: &checker{drop: errors.New("its process did not finish within 1m0s")},
			want: "the runtime check failed: a container could not drop to an unprivileged user, as every " +
				"database image does when it starts: its process did not finish within 1m0s"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			check := RuntimeCheck{Runtime: test.runtime, Init: "/usr/local/lib/fastploy/bin/fastploy-init",
				Pause: time.Millisecond}
			outcome := check.Execute(t.Context(), v1.Work{}, &v1.RuntimeCheck{})
			if test.want == "" {
				if outcome.State != v1.ResultSucceeded || test.runtime.asked != 3 ||
					test.runtime.init != check.Init {
					t.Fatalf("outcome %+v after %d questions with %q", outcome, test.runtime.asked, test.runtime.init)
				}
				return
			}
			if outcome.State != v1.ResultFailed || outcome.Error != test.want {
				t.Fatalf("outcome %+v, want FAILED with %q", outcome, test.want)
			}
		})
	}
}

// TestRuntimeCheckGivesUpOnContainerd fails the check, without a container, while containerd never answers.
func TestRuntimeCheckGivesUpOnContainerd(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	runtime := &checker{answers: []error{errors.New("connection refused")}}
	err := RuntimeCheck{Runtime: runtime, Pause: time.Millisecond}.Run(ctx)
	if err == nil || !strings.Contains(err.Error(), "Fastploy's containerd did not answer") || runtime.init != "" {
		t.Fatalf("Run = %v, want containerd's silence", err)
	}
}
