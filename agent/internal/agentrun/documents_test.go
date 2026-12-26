package agentrun

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	fpruntime "github.com/fastploy/fastploy/agent/internal/runtime"
)

// A document is lost while its file cannot be read: not before the first one, and no longer once the control plane
// sent it again. Its file is read again only when it changed.
func TestTheLostDocumentsAreThoseWhoseFileIsDamaged(t *testing.T) {
	store := fpruntime.Store{Directory: filepath.Join(t.TempDir(), "workloads")}
	reads := 0
	load := damaged(store.Load)
	kept := &documents{all: []document{{v1.KindWorkloadsDesired, store.Path(), func() bool {
		reads++
		return load()
	}}}}
	expect := func(what string, want []v1.Kind) {
		t.Helper()
		if lost := kept.lost(); lost == nil || !slices.Equal(lost, want) {
			t.Fatalf("%s: lost %v, want %v", what, lost, want)
		}
	}
	expect("before the first document", []v1.Kind{})
	applied := fpruntime.Applied{Revision: "1", Document: v1.WorkloadsDesired{Replicas: []v1.Replica{}}}
	if err := store.Save(applied); err != nil {
		t.Fatal(err)
	}
	expect("applied", []v1.Kind{})
	for _, content := range []string{"", `{"revision":"1","do`, "\x00\x00\x00"} {
		if err := os.WriteFile(store.Path(), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		expect("damaged", []v1.Kind{v1.KindWorkloadsDesired})
	}
	before := reads
	expect("still damaged", []v1.Kind{v1.KindWorkloadsDesired})
	if reads != before {
		t.Error("read an unchanged file again")
	}
	if err := store.Save(applied); err != nil {
		t.Fatal(err)
	}
	expect("sent again", []v1.Kind{})
}

// A session ends for a fresh hello when the Server can do something else or lost a document the last hello did not
// name, and not again for one it named or got back.
func TestAHelloIsOutOfDateOnceADocumentIsLost(t *testing.T) {
	can := []v1.Capability{v1.CapabilityMesh}
	mesh, workloads := []v1.Kind{v1.KindMeshConfig}, []v1.Kind{v1.KindMeshConfig, v1.KindWorkloadsDesired}
	var last said
	last.say(can, mesh)
	for name, now := range map[string]struct {
		can   []v1.Capability
		lost  []v1.Kind
		stale bool
	}{
		"the same":            {can, mesh, false},
		"another one is lost": {can, workloads, true},
		"it came back":        {can, []v1.Kind{}, false},
		"a new capability":    {append(slices.Clone(can), v1.CapabilityProxy), mesh, true},
	} {
		if got := last.stale(now.can, now.lost); got != now.stale {
			t.Errorf("%s: stale %v", name, got)
		}
	}
}

// The control plane shows the containerd version of the last hello, so an upgrade under an open session asks for one.
func TestAHelloIsOutOfDateOnceTheRuntimeIsUpgraded(t *testing.T) {
	can, lost := []v1.Capability{v1.CapabilityMesh}, []v1.Kind{}
	var last said
	last.say(can, lost)
	last.runtimeUpgraded()
	if !last.stale(can, lost) {
		t.Error("the hello still names the runtime before")
	}
	last.say(can, lost)
	if last.stale(can, lost) {
		t.Error("the next hello is out of date as well")
	}
}

func TestARuntimeThatFailedItsCheckIsCheckedAgain(t *testing.T) {
	broken := errors.New("containerd did not answer")
	told := 0
	var changed bool
	var checked error
	install := upgradeRuntime(func(context.Context, string) (bool, error) { return changed, nil },
		func(context.Context) error { return checked }, func() { told++ })
	for _, step := range []struct {
		name    string
		changed bool
		check   error
		want    error
		told    int
	}{
		{"nothing changed", false, broken, nil, 0},
		{"new programs fail", true, broken, broken, 1},
		{"the same programs fail again", false, broken, broken, 2},
		{"the same programs pass", false, nil, nil, 3},
		{"they passed already", false, broken, nil, 3},
	} {
		changed, checked = step.changed, step.check
		if err := install(t.Context(), ""); !errors.Is(err, step.want) || told != step.told {
			t.Errorf("%s: error %v, told %d times", step.name, err, told)
		}
	}
}
