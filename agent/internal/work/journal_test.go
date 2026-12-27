package work

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func TestAnItemsTextGoesOnceTheControlPlaneHasItsResult(t *testing.T) {
	directory := t.TempDir()
	journal, err := OpenJournal(directory)
	if err != nil {
		t.Fatal(err)
	}
	const id = "2f1c1a52-0f0e-4f0b-8f51-4d4e2f8f0a01"
	payload := `{"replicas":[]}`
	now := time.Now()
	entry := Entry{Work: v1.Work{ID: id, Kind: "workloads.desired", Payload: []byte(payload), Deadline: now},
		Attempt: 1, State: v1.ResultRunning, AcceptedAt: now, UpdatedAt: now}
	if _, _, err := journal.Create(entry); err != nil {
		t.Fatal(err)
	}
	change := func(name, state, acknowledged, want string) {
		t.Helper()
		changed, err := journal.Update(id, func(entry *Entry) { entry.State, entry.Acknowledged = state, acknowledged })
		if err != nil {
			t.Fatal(err)
		}
		kept, _ := journal.Get(id)
		if string(kept.Work.Payload) != want {
			t.Fatalf("%s: it keeps %q", name, kept.Work.Payload)
		}
		if result := changed.Result(); result.WorkID != id || result.State != state {
			t.Fatalf("%s: its result is %+v", name, result)
		}
	}
	change("it runs, and the control plane knows", v1.ResultRunning, "1:RUNNING", payload)
	change("it ended", v1.ResultSucceeded, "1:RUNNING", payload)
	change("the control plane has its end", v1.ResultSucceeded, "1:SUCCEEDED", "")

	// One an earlier Agent kept whole is held without it too.
	file := filepath.Join(directory, id+".json")
	whole := `{"work":{"id":"` + id + `","kind":"workloads.desired","revision":null,"payload":` + payload +
		`,"deadline":"2026-12-27T00:00:00Z"},"attempt":1,"state":"SUCCEEDED","acknowledged":"1:SUCCEEDED"}`
	if err := os.WriteFile(file, []byte(whole), 0o600); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenJournal(directory)
	if err != nil {
		t.Fatal(err)
	}
	if kept, ok := reopened.Get(id); !ok || len(kept.Work.Payload) != 0 || !kept.acknowledged() {
		t.Fatalf("it keeps %+v", kept)
	}
}
