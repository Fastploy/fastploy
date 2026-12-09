// Command dr33 is the Agent's side of tools/drills/dr-33-control-plane-restore.sh: the real
// workloads executor, with no containers behind it, takes the documents a control plane restored from an earlier
// point made for Server B. It applies applied.json, the document B applied in the time the restore lost; refuses
// stale.json, the one the restored control plane made from what it remembered; and applies caught-up.json, the one it
// made once it took B's generation and epochs from B's heartbeat. It prints one JSON line with each outcome and exits
// 1 when any is not as the drill wants. It lives under testdata, so it never ships.
//
//	dr33 DIR
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/runtime"
)

type document struct {
	Revision string              `json:"revision"`
	Document v1.WorkloadsDesired `json:"document"`
}

type outcome struct {
	Document   string `json:"document"`
	Generation int64  `json:"generation"`
	State      string `json:"state"`
	Error      string `json:"error,omitempty"`
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: dr33 DIR")
		os.Exit(2)
	}
	store, err := os.MkdirTemp("", "dr33-")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(store)
	reconciler := &runtime.Reconciler{Store: runtime.Store{Directory: store}}
	want := map[string]string{"applied": v1.ResultSucceeded, "stale": v1.ResultFailed,
		"caught-up": v1.ResultSucceeded}
	outcomes := []outcome{}
	failed := false
	for _, name := range []string{"applied", "stale", "caught-up"} {
		data, err := os.ReadFile(filepath.Join(os.Args[1], name+".json"))
		if err != nil {
			panic(err)
		}
		var doc document
		if err := json.Unmarshal(data, &doc); err != nil {
			panic(err)
		}
		result := reconciler.Execute(context.Background(), v1.Work{Revision: &doc.Revision}, &doc.Document)
		outcomes = append(outcomes, outcome{Document: name, Generation: doc.Document.Generation,
			State: result.State, Error: result.Error})
		failed = failed || result.State != want[name]
	}
	line, _ := json.Marshal(outcomes)
	fmt.Println(string(line))
	if failed {
		os.Exit(1)
	}
}
