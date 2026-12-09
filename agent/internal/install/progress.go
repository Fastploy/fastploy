package install

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	progressPath     = "/v1/progress"
	progressAttempts = 3
)

// progressReporter prints each step's state for the person at the terminal and sends it to POST /v1/progress: with the
// setup code until the Server is enrolled, as a signed request from then on.
type progressReporter struct {
	out    io.Writer
	client *identity.Client
	code   string
	id     *identity.Identity
	server string
	// retryDelay is the wait before a report's next attempt; tests shorten it.
	retryDelay time.Duration
	clock      Clock
	// last is the last report the control plane took, which the same report again need not repeat.
	last []byte
}

// enrolled switches the reports to signed requests as this Server.
func (r *progressReporter) enrolled(id *identity.Identity, serverID string) {
	r.id, r.server = id, serverID
}

func (r *progressReporter) Report(ctx context.Context, step Step, progress v1.Progress) {
	line := fmt.Sprintf("Step %d, %s: %s", step.Number, step.Name, strings.ToLower(progress.State))
	if progress.Detail != nil {
		line += "\n  " + strings.ReplaceAll(*progress.Detail, "\n", "\n  ")
	}
	fmt.Fprintln(r.out, line)
	if r.client == nil {
		return
	}
	if encoded, err := v1.Encode(progress); err == nil && bytes.Equal(encoded, r.last) {
		return
	}
	if err := r.send(ctx, progress); err != nil {
		fmt.Fprintf(r.out, "  (not shown in Fastploy: %v)\n", err)
	}
}

// send tries a report three times; a refusal other than a rate limit or a fault of the control plane is not retried.
func (r *progressReporter) send(ctx context.Context, progress v1.Progress) error {
	body, err := v1.Encode(progress)
	if err != nil {
		return err
	}
	for attempt := 1; ; attempt++ {
		if r.server != "" {
			_, err = r.client.SignedPost(ctx, r.id, r.server, progressPath, body)
		} else {
			_, err = r.client.PostWithSetupCode(ctx, progressPath, body, r.code)
		}
		var refused *identity.RefusedError
		final := errors.As(err, &refused) && refused.Status != http.StatusTooManyRequests && refused.Status < 500
		if err == nil {
			r.last = body
		}
		if err == nil || final || attempt == progressAttempts {
			return err
		}
		if err := wait(ctx, r.clock, r.retryDelay); err != nil {
			return err
		}
	}
}
