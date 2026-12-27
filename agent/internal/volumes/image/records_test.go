package image

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRecordsRoundTrip(t *testing.T) {
	directory := t.TempDir()
	created := time.Date(2026, 11, 25, 12, 0, 0, 0, time.UTC)
	want := Volume{Name: "pvc-1", SizeBytes: gib, Created: created, Source: "snapshot/snapshot-1"}
	if err := writeRecord(filepath.Join(directory, "pvc-1.json"), want); err != nil {
		t.Fatal(err)
	}
	if err := writeRecord(filepath.Join(directory, "pvc-0.json"), Volume{Name: "pvc-0", SizeBytes: 2 * gib}); err != nil {
		t.Fatal(err)
	}
	// A temporary file of an interrupted write is not a record.
	if err := os.WriteFile(filepath.Join(directory, "pvc-2.json.tmp"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, found, err := readRecord[Volume](filepath.Join(directory, "pvc-1.json"))
	if err != nil || !found || got != want {
		t.Fatalf("readRecord = %+v, %v, %v; want %+v", got, found, err, want)
	}
	if _, found, err := readRecord[Volume](filepath.Join(directory, "pvc-9.json")); found || err != nil {
		t.Fatalf("a missing record = found %v, %v", found, err)
	}
	all, err := readRecords[Volume](directory)
	if err != nil || len(all) != 2 || all[0].Name != "pvc-0" || all[1].Name != "pvc-1" {
		t.Fatalf("readRecords = %+v, %v", all, err)
	}
	if allocatedBytes(all) != 3*gib {
		t.Fatalf("allocatedBytes = %d", allocatedBytes(all))
	}
	if err := os.WriteFile(filepath.Join(directory, "bad.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readRecords[Volume](directory); err == nil {
		t.Fatal("a corrupt record must fail the listing, not vanish from it")
	}
}

func TestACopyAndTheVolumeItReplacesShareTheirRoom(t *testing.T) {
	at := func(minute int) time.Time { return time.Date(2026, 11, 25, 12, minute, 0, 0, time.UTC) }
	database := Volume{Name: "m", SizeBytes: 5 * gib, Created: at(0)}
	updated := Volume{Name: "z", SizeBytes: 5 * gib, Created: at(1), Replaces: "m"}
	larger := Volume{Name: "z", SizeBytes: 6 * gib, Created: at(1), Replaces: "m"}
	second := Volume{Name: "a", SizeBytes: 5 * gib, Created: at(2), Replaces: "m"}
	undone := Volume{Name: "a", SizeBytes: 5 * gib, Created: at(2), Replaces: "z"}
	for name, test := range map[string]struct {
		volumes []Volume
		want    int64
	}{
		"a copy beside its volume":              {[]Volume{database, updated}, 5 * gib},
		"a larger copy":                         {[]Volume{database, larger}, 6 * gib},
		"a copy whose volume is gone":           {[]Volume{updated}, 5 * gib},
		"a second copy of one volume":           {[]Volume{second, database, updated}, 10 * gib},
		"a copy of a copy that shares its room": {[]Volume{undone, database, updated}, 10 * gib},
		"a copy of a copy on its own":           {[]Volume{undone, updated}, 5 * gib},
	} {
		if got := allocatedBytes(test.volumes); got != test.want {
			t.Errorf("%s: allocatedBytes = %d, want %d", name, got, test.want)
		}
	}
}

func TestSnapshotsOf(t *testing.T) {
	snapshots := []Snapshot{{Name: "a", SourceVolume: "v1"}, {Name: "b", SourceVolume: "v2"}, {Name: "c", SourceVolume: "v1"}}
	if snapshotsOf(snapshots, "v1") != 2 || snapshotsOf(snapshots, "v9") != 0 {
		t.Error("snapshotsOf counts the snapshots of one volume")
	}
}
