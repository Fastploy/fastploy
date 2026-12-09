package runtime

import (
	"compress/gzip"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestArchiveRefusesBadRequestsBeforeReadingAnything(t *testing.T) {
	_, _, server := streamsFor(t)
	base := server.URL + Prefix + "containers/"
	cases := map[string]int{
		"r-a/archive?environment=staging&path=/etc": http.StatusForbidden,
		"r-zz/archive?environment=prod&path=/etc":   http.StatusNotFound,
		"r-stopped/archive?environment=prod&path=/": http.StatusConflict,
	}
	for _, path := range []string{"", "etc", "./etc", "/etc/", "/etc/../root", "/etc//passwd", "/etc/.", "/a\x00b"} {
		cases["r-a/archive?environment=prod&path="+url.QueryEscape(path)] = http.StatusBadRequest
	}
	for path, want := range cases {
		if code, body := get(t, base+path); code != want {
			t.Errorf("%s: %d %s, want %d", path, code, body, want)
		}
	}
}

// fakeArchives snapshots a volume for an archive by handing out a directory, and records each snapshot and release.
type fakeArchives struct {
	root     string
	fail     error
	mu       sync.Mutex
	taken    []string
	released atomic.Int32
}

func (f *fakeArchives) SnapshotForArchive(_ context.Context, volume string) (string, func(), error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail != nil {
		return "", nil, f.fail
	}
	f.taken = append(f.taken, volume)
	return f.root, func() { f.released.Add(1) }, nil
}

// OpenReturned answers the returned copy "vol-away", whose image is "an image".
func (f *fakeArchives) OpenReturned(_ context.Context, volume string) (io.ReadCloser, string, error) {
	if volume != "vol-away" {
		return nil, "", errors.New("returned copy " + volume + " not found")
	}
	return io.NopCloser(strings.NewReader("an image")), "c0ffee", nil
}

func (f *fakeArchives) snapshots() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.taken)
}

func TestAVolumeArchiveRefusesBadRequestsBeforeSnapshotting(t *testing.T) {
	archives := &fakeArchives{root: t.TempDir()}
	_, _, server := streamsFor(t, func(streams *Streams) { streams.Volumes = archives })
	base := server.URL + Prefix + "volumes/"
	cases := map[string]int{"vol-a/logs": http.StatusNotFound, "../etc/archive": http.StatusNotFound}
	for _, path := range []string{"etc", "/etc/", "/etc/../root"} {
		cases["vol-a/archive?path="+url.QueryEscape(path)] = http.StatusBadRequest
	}
	for path, want := range cases {
		if code, body := get(t, base+path); code != want {
			t.Errorf("%s: %d %s, want %d", path, code, body, want)
		}
	}
	if taken := archives.snapshots(); len(taken) != 0 {
		t.Fatalf("snapshotted %v", taken)
	}
	archives.mu.Lock()
	archives.fail = errors.New("a snapshot does not fit")
	archives.mu.Unlock()
	if code, body := get(t, base+"vol-a/archive"); code != http.StatusConflict ||
		!strings.Contains(body, "a snapshot does not fit") {
		t.Fatalf("%d %s", code, body)
	}
	_, _, without := streamsFor(t)
	if code, _ := get(t, without.URL+Prefix+"volumes/vol-a/archive"); code != http.StatusServiceUnavailable {
		t.Fatalf("without volumes: %d", code)
	}
}

func TestAReturnedCopyDownloadsAsItsImageGzippedWithItsChecksum(t *testing.T) {
	archives := &fakeArchives{root: t.TempDir()}
	_, _, server := streamsFor(t, func(streams *Streams) { streams.Volumes = archives })
	response, err := http.Get(server.URL + Prefix + "volumes/vol-away/returned")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || response.Header.Get("X-Fastploy-Image-Sha256") != "c0ffee" ||
		!strings.Contains(response.Header.Get("Content-Disposition"), "vol-away.img.gz") {
		t.Fatalf("%d %v", response.StatusCode, response.Header)
	}
	unzipped, err := gzip.NewReader(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	if image, err := io.ReadAll(unzipped); err != nil || string(image) != "an image" {
		t.Fatalf("image %q, %v", image, err)
	}
	if code, _ := get(t, server.URL+Prefix+"volumes/vol-other/returned"); code != http.StatusNotFound {
		t.Fatalf("a copy that is not there: %d", code)
	}
	if taken := archives.snapshots(); len(taken) != 0 {
		t.Fatalf("a returned copy was snapshotted: %v", taken)
	}
}
