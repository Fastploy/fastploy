package image

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"testing"
)

// fakeSystemd keeps the transient units loaded as systemd does: systemd-run refuses a name still loaded, and systemctl
// stop refuses one not loaded. A stop while the store's lock is free, when a freeze could be under way, is unlocked.
type fakeSystemd struct {
	mu       sync.Mutex
	loaded   map[string]bool
	store    *Store
	unlocked []string
}

func thawingStore(t *testing.T, loaded ...string) (*Store, *fakeSystemd) {
	t.Helper()
	store, err := Open(Config{Root: t.TempDir(), ThawTimer: true})
	if err != nil {
		t.Fatal(err)
	}
	systemd := &fakeSystemd{loaded: map[string]bool{}, store: store}
	for _, unit := range loaded {
		systemd.loaded[unit] = true
	}
	store.systemd = systemd.run
	return store, systemd
}

func (f *fakeSystemd) run(_ context.Context, name string, args ...string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if name == "systemd-run" {
		unit := transientUnit(args)
		if f.loaded[unit] {
			return nil, fmt.Errorf("Failed to start transient service unit: Unit %s was already loaded or has a "+
				"fragment file.", unit)
		}
		f.loaded[unit] = true
		return nil, nil
	}
	unit := args[len(args)-1]
	if f.store.mu.TryLock() {
		f.store.mu.Unlock()
		f.unlocked = append(f.unlocked, unit)
	}
	if !f.loaded[unit] {
		return nil, fmt.Errorf("Failed to stop %s: Unit %s not loaded.", unit, unit)
	}
	delete(f.loaded, unit)
	return nil, nil
}

// transientUnit is the unit a systemd-run command line starts: its timer when it has one.
func transientUnit(args []string) string {
	unit, suffix := "", ".service"
	for _, arg := range args {
		if value, ok := strings.CutPrefix(arg, "--unit="); ok {
			unit = value
		}
		if strings.HasPrefix(arg, "--on-active=") {
			suffix = ".timer"
		}
	}
	return unit + suffix
}

func (f *fakeSystemd) units() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Sorted(maps.Keys(f.loaded))
}

func TestArmingTheThawReplacesTheUnitsAnEarlierAttemptLeft(t *testing.T) {
	for name, left := range map[string][]string{
		"nothing":                   nil,
		"the service":               {"fastploy-frozen-vol-1.service"},
		"the service and its timer": {"fastploy-frozen-vol-1.service", "fastploy-thaw-vol-1.timer"},
	} {
		t.Run(name, func(t *testing.T) {
			store, systemd := thawingStore(t, left...)
			store.mu.Lock()
			defer store.mu.Unlock()
			disarm, err := store.armThaws(context.Background(), "vol-1", "/run/fastploy/volumes/vol-1")
			if err != nil {
				t.Fatalf("arming with %q left: %v", left, err)
			}
			if units := systemd.units(); !slices.Equal(units,
				[]string{"fastploy-frozen-vol-1.service", "fastploy-thaw-vol-1.timer"}) {
				t.Errorf("armed %q", units)
			}
			disarm()
			if units := systemd.units(); len(units) != 0 {
				t.Errorf("left after the thaw: %q", units)
			}
		})
	}
}

func TestTheAgentStopsTheThawUnitsAnEarlierAgentLeftWhenItStarts(t *testing.T) {
	store, systemd := thawingStore(t, "fastploy-frozen-vol-1.service", "fastploy-thaw-vol-1.timer",
		"fastploy-frozen-vol-2.service")
	for _, volume := range []string{"vol-1", "vol-2"} {
		if err := writeRecord(store.files.volumeRecord(volume), Volume{Name: volume, SizeBytes: gib}); err != nil {
			t.Fatal(err)
		}
	}
	store.ThawMounted(context.Background())
	if units := systemd.units(); len(units) != 0 {
		t.Errorf("left after the start: %q", units)
	}
	// Every freeze holds the store's lock from arming its units to stopping them.
	if len(systemd.unlocked) != 0 {
		t.Errorf("stopped while a freeze could be under way: %q", systemd.unlocked)
	}
}

func TestAFrozenVolumeIsThawedWhenTheServerShutsDown(t *testing.T) {
	args := thawService("vol-1", "/run/fastploy/volumes/vol-1")
	for _, want := range []string{
		"--unit=fastploy-frozen-vol-1",
		"--property=Type=oneshot",
		"--property=RemainAfterExit=yes",
		"--property=Conflicts=shutdown.target",
		"--property=Before=shutdown.target",
		"--property=RequiresMountsFor=/run/fastploy/volumes/vol-1",
		`--property=ExecStop=-/usr/sbin/fsfreeze --unfreeze "/run/fastploy/volumes/vol-1"`,
	} {
		if !slices.Contains(args, want) {
			t.Errorf("%s is missing from %q", want, args)
		}
	}
	if args[len(args)-1] != "/bin/true" {
		t.Errorf("the service's start is %q", args[len(args)-1])
	}
}

func TestAFrozenVolumeIsThawedByATimerWhenTheAgentDies(t *testing.T) {
	want := []string{"--quiet", "--collect", "--unit=fastploy-thaw-vol-1", "--on-active=15s",
		"--timer-property=AccuracySec=1s", "systemctl", "stop", "fastploy-frozen-vol-1.service"}
	if args := thawTimer("vol-1"); !slices.Equal(args, want) {
		t.Errorf("thawTimer = %q", args)
	}
}
