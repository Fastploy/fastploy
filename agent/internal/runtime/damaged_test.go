package runtime

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/statefile"
)

// eachDamage runs test on a file holding each thing a power cut or a failing disk leaves of one.
func eachDamage(t *testing.T, test func(t *testing.T, damage func(path string))) {
	t.Helper()
	for name, content := range map[string]string{"empty": "", "truncated": `{"revision":"5","docum`,
		"garbage": strings.Repeat("\x00", 64)} {
		t.Run(name, func(t *testing.T) {
			test(t, func(path string) {
				if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
					t.Fatal(err)
				}
			})
		})
	}
}

// Documents that cannot be read say so, which has the control plane send them again (agentrun), and the next one
// takes their place.
func TestADamagedDocumentIsToldFromAMissingOne(t *testing.T) {
	eachDamage(t, func(t *testing.T, damage func(string)) {
		store := Store{Directory: t.TempDir()}
		damage(store.Path())
		if _, err := store.Load(); !errors.Is(err, statefile.ErrDamaged) {
			t.Fatalf("workloads: %v", err)
		}
		if err := store.Save(Applied{Revision: "6", Document: v1.WorkloadsDesired{Replicas: []v1.Replica{}}}); err != nil {
			t.Fatal(err)
		}
		if applied, err := store.Load(); err != nil || applied.Revision != "6" {
			t.Fatalf("after the next one: %+v, %v", applied, err)
		}

		now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
		s := newSealer(t)
		credentials := credentialsStore(t, s, &now)
		damage(credentials.Path())
		if _, err := credentials.Load(); !errors.Is(err, statefile.ErrDamaged) {
			t.Fatalf("storage credentials: %v", err)
		}
		keep(t, credentials, "sha256:2", storageCredential(t, s, v1.StorageConsumerWAL, "policy-1", nil))
		if kept, err := credentials.Load(); err != nil || kept.Revision != "sha256:2" {
			t.Fatalf("after the next one: %+v, %v", kept, err)
		}
	})
}

// A damaged lease.json starts the Agent all the same. What it held is unknown, so nothing a move could have taken
// runs on this boot's times: it waits for the control plane's renewal.
func TestADamagedLeaseWaitsForARenewal(t *testing.T) {
	eachDamage(t, func(t *testing.T, damage func(string)) {
		bed := newLeaseBed(t, "b")
		bed.renew("r1", 1)
		bed.allowed(true, "renewed")
		damage(bed.lease.keptPath())
		bed.open()
		bed.allowed(false, "started again without its lease")
		bed.renew("r1", 1)
		bed.allowed(true, "renewed again")
	})
}

// Damaged times alone count as another boot's.
func TestDamagedLeaseTimesAreVoid(t *testing.T) {
	eachDamage(t, func(t *testing.T, damage func(string)) {
		bed := newLeaseBed(t, "b")
		bed.renew("r1", 1)
		damage(bed.lease.timesPath())
		bed.open()
		bed.allowed(false, "started again without its times")
	})
}

// A damaged cron.json starts the Agent all the same: which due times ran is unknown, so a job goes on with its next
// one and runs none twice, the one that just fell due included.
func TestADamagedCronStateRunsNothingTwice(t *testing.T) {
	eachDamage(t, func(t *testing.T, damage func(string)) {
		c := newCronTest(t)
		c.at(time.Second)
		c.running("run-1")
		c.fake.exitTask("run-1", 0, false)
		c.ended("run-1")
		damage(filepath.Join(c.cron.Directory, "cron.json"))
		c.restart()
		c.at(2 * time.Second)
		if runs := c.runs(); len(runs) != 0 {
			t.Fatalf("ran again: %s", states(runs))
		}
		c.at(15 * time.Minute)
		if runs := c.runs(); len(runs) != 1 || runs[0].DueAt.Format("15:04") != "10:15" {
			t.Fatalf("the next due time: %s", states(runs))
		}
	})
}
