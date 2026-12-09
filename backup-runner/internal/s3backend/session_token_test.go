// SPDX-License-Identifier: Apache-2.0

package s3backend_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/fastploy/fastploy/backup-runner/internal/s3backend"
)

func TestS3BackendSendsTheSessionTokenOfShortLivedCredentials(t *testing.T) {
	var mu sync.Mutex
	var tokens []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		tokens = append(tokens, r.Header.Get("X-Amz-Security-Token"))
		mu.Unlock()
		w.Header().Set("ETag", `"etag"`)
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	backend, err := s3backend.New(s3backend.Config{
		Endpoint:     server.URL,
		Bucket:       "fastploy-backups",
		AccessKey:    "parent-key",
		SecretKey:    "derived-secret",
		SessionToken: "session-token",
		UsePathStyle: true,
	})
	if err != nil {
		t.Fatalf("create S3 backend: %v", err)
	}
	_ = backend.TestConnection(context.Background())

	mu.Lock()
	defer mu.Unlock()
	if len(tokens) == 0 {
		t.Fatal("no request reached storage")
	}
	for _, token := range tokens {
		if token != "session-token" {
			t.Fatalf("request carried session token %q", token)
		}
	}
}
