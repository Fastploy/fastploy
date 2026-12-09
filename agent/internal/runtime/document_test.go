package runtime

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

func TestBackoffDoublesToFiveMinutes(t *testing.T) {
	for crashes, want := range map[int]time.Duration{0: 0, 1: 10 * time.Second, 2: 20 * time.Second,
		3: 40 * time.Second, 5: 160 * time.Second, 6: 5 * time.Minute, 30: 5 * time.Minute} {
		if got := backoff(crashes); got != want {
			t.Errorf("backoff(%d) = %s, want %s", crashes, got, want)
		}
	}
	if nextCrashes(5, 9*time.Minute) != 6 || nextCrashes(5, 10*time.Minute) != 1 {
		t.Fatal("ten minutes of running does not reset the count")
	}
}

func TestValidateRefusesWhatCannotRun(t *testing.T) {
	probe := func(change func(*v1.Probe)) func(*v1.Replica) {
		return func(r *v1.Replica) {
			p := v1.Probe{TCP: &v1.TCPProbe{Port: 80}, PeriodSeconds: 1, TimeoutSeconds: 1, FailureThreshold: 1,
				SuccessThreshold: 1}
			change(&p)
			r.Spec.Readiness = &p
		}
	}
	cases := map[string]func(*v1.Replica){
		"cannot name a container":    func(r *v1.Replica) { r.ID = "R_A" },
		"is not named by its digest": func(r *v1.Replica) { r.Spec.Image = "nginx:1.27" },
		"priority":                   func(r *v1.Replica) { r.Priority = "URGENT" },
		"state":                      func(r *v1.Replica) { r.State = "PAUSE" },
		"stop signal":                func(r *v1.Replica) { r.Spec.StopSignal = new("SIGNOPE") },
		"grace period":               func(r *v1.Replica) { r.Spec.GracePeriodSeconds = -1 },
		"no App or Environment":      func(r *v1.Replica) { r.Environment = "" },
		"is not a Replica's":         func(r *v1.Replica) { r.Role = v1.RoleTask },
		"exactly one of":             probe(func(p *v1.Probe) { p.HTTP = &v1.HTTPProbe{Port: 80, Path: "/"} }),
		"command is empty":           probe(func(p *v1.Probe) { p.TCP, p.Command = nil, &[]string{} }),
		"at least 1":                 probe(func(p *v1.Probe) { p.PeriodSeconds = 0 }),
	}
	for want, change := range cases {
		replica := testReplica("r-a")
		change(&replica)
		err := Validate(v1.WorkloadsDesired{Replicas: []v1.Replica{replica}})
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", want, err)
		}
	}
	twice := v1.WorkloadsDesired{Replicas: []v1.Replica{testReplica("r-a"), testReplica("r-a")}}
	if err := Validate(twice); err == nil || !strings.Contains(err.Error(), "appears twice") {
		t.Fatal(err)
	}
}

func TestAPoolersRoleMakesItsOwnContainer(t *testing.T) {
	app := testReplica("r-a")
	pooler := testReplica("r-a")
	pooler.Role = v1.RolePooler
	if err := Validate(v1.WorkloadsDesired{Replicas: []v1.Replica{pooler}}); err != nil {
		t.Fatal(err)
	}
	if specHash(pooler) == specHash(app) {
		t.Fatal("a role changed and the container would be kept")
	}
	// An App's own Replica hashes without its role, so an Agent update replaces no running container.
	unroled := app
	unroled.Role = ""
	if specHash(unroled) != specHash(app) {
		t.Fatal("an App's Replica hashes differently than before roles")
	}
}

func TestAStopSignalNoneNamesIsTheImagesOwn(t *testing.T) {
	signal, err := stopSignal(nil)
	if err != nil || signal != ImageStopSignal {
		t.Fatal(signal, err)
	}
	replica := testReplica("r-a")
	replica.Spec.StopSignal = nil
	if err := Validate(v1.WorkloadsDesired{Replicas: []v1.Replica{replica}}); err != nil {
		t.Fatal(err)
	}
}

func TestTheFixturesDocumentIsValid(t *testing.T) {
	data, err := os.ReadFile("../../protocol/v1/testdata/work.workloads.desired.json")
	if err != nil {
		t.Fatal(err)
	}
	var item v1.Work
	if err := v1.Decode(data, &item); err != nil {
		t.Fatal(err)
	}
	payload, err := item.DecodePayload()
	if err != nil {
		t.Fatal(err)
	}
	if err := Validate(*payload.(*v1.WorkloadsDesired)); err != nil {
		t.Fatal(err)
	}
}

func TestTheStoreKeepsTheDocumentPrivate(t *testing.T) {
	store := Store{Directory: filepath.Join(t.TempDir(), "workloads")}
	if applied, err := store.Load(); err != nil || applied != nil {
		t.Fatalf("before the first: %v %v", applied, err)
	}
	want := Applied{Revision: "5", Document: v1.WorkloadsDesired{Replicas: []v1.Replica{testReplica("r-a")}}}
	if err := store.Save(want); err != nil {
		t.Fatal(err)
	}
	info, _ := os.Stat(filepath.Join(store.Directory, "desired.json"))
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", info.Mode())
	}
	got, err := store.Load()
	if err != nil || got.Revision != "5" || got.Document.Replicas[0].ID != "r-a" {
		t.Fatalf("%+v %v", got, err)
	}
	_ = os.WriteFile(filepath.Join(store.Directory, "desired.json"), []byte(`{"revision":"5"}`), 0o600)
	if _, err := store.Load(); err == nil {
		t.Fatal("a damaged document was read")
	}
}

func TestSignalNames(t *testing.T) {
	if name := signalName(137); name == nil || *name != "SIGKILL" {
		t.Fatalf("%v", name)
	}
	if signalName(1) != nil || signalName(128) != nil {
		t.Fatal("a plain exit code named a signal")
	}
}

// TestTheDrillsDocumentIsValid keeps tools/drills/dr-runtime.sh's document decodable as the Agent decodes it.
func TestTheDrillsDocumentIsValid(t *testing.T) {
	data, err := os.ReadFile("testdata/runtime-drill/workloads.json")
	if err != nil {
		t.Fatal(err)
	}
	var document v1.WorkloadsDesired
	if err := v1.Decode(data, &document); err != nil {
		t.Fatal(err)
	}
	if err := Validate(document); err != nil {
		t.Fatal(err)
	}
}
