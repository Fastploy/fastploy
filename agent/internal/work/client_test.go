package work

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/fastploy/fastploy/agent/internal/identity"
	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// The control plane's answer to a result says whether to send it again: 404 and the refusals that cannot change
// (400, 413) stop it, anything else is tried again.
func TestTheClientSaysWhetherAResultIsWorthSendingAgain(t *testing.T) {
	status := http.StatusOK
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"error":"x"}`))
	}))
	defer server.Close()
	id, err := identity.Generate()
	if err != nil {
		t.Fatal(err)
	}
	agents, err := identity.NewClient(server.URL, "agents.fastploy.test")
	if err != nil {
		t.Fatal(err)
	}
	client := ControlPlaneClient{Client: agents, Identity: id, ServerID: "4b7c2a10-8d3e-4f6a-9b21-5c0d7e8f9a12"}
	result := v1.Result{WorkID: reportID, Attempt: 1, State: v1.ResultSucceeded, Data: []byte("null")}
	for _, check := range []struct {
		status int
		want   error
	}{
		{http.StatusNotFound, ErrUnknownWork},
		{http.StatusBadRequest, ErrResultRefused},
		{http.StatusRequestEntityTooLarge, ErrResultRefused},
	} {
		status = check.status
		if err := client.SendResult(context.Background(), result); !errors.Is(err, check.want) {
			t.Errorf("%d: %v", check.status, err)
		}
	}
	for _, transient := range []int{http.StatusInternalServerError, http.StatusUnauthorized, http.StatusServiceUnavailable} {
		status = transient
		err := client.SendResult(context.Background(), result)
		if err == nil || errors.Is(err, ErrUnknownWork) || errors.Is(err, ErrResultRefused) {
			t.Errorf("%d: %v", transient, err)
		}
	}
}
