package runtime

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"github.com/containerd/containerd/v2/core/remotes/docker"
	ocispec "github.com/opencontainers/image-spec/specs-go/v1"
)

// layerDigest names the layer; the fetcher under test leaves checking it to the content store.
const layerDigest = "sha256:84d89877f0d4041efb6bf91a16f0248f2fd573e6af05c19f96bedb9f882f7882"

// layerLink is a registry of one layer behind a link each test breaks its own way: answer gives each request its
// body, from the byte the request asks for.
type layerLink struct {
	layer  string
	ranges []string
	answer func(ctx context.Context, try int, rest string) (io.Reader, error)
}

func (l *layerLink) RoundTrip(request *http.Request) (*http.Response, error) {
	asked, from := request.Header.Get("Range"), 0
	if asked != "" {
		if _, err := fmt.Sscanf(asked, "bytes=%d-", &from); err != nil {
			return nil, err
		}
	}
	l.ranges = append(l.ranges, asked)
	body, err := l.answer(request.Context(), len(l.ranges), l.layer[from:])
	if err != nil {
		return nil, err
	}
	status := http.StatusOK
	if asked != "" {
		status = http.StatusPartialContent
	}
	return &http.Response{StatusCode: status, Header: http.Header{}, ContentLength: int64(len(l.layer) - from),
		Body: io.NopCloser(body), Request: request}, nil
}

// pull reads the layer as a containerd pull does.
func (l *layerLink) pull(t *testing.T) (string, error) {
	t.Helper()
	hosts := docker.ConfigureDefaultRegistries(docker.WithClient(&http.Client{Transport: resumingTransport{base: l}}))
	fetcher, err := docker.NewResolver(docker.ResolverOptions{Hosts: hosts}).
		Fetcher(t.Context(), "registry.example.com/app:1")
	if err != nil {
		t.Fatal(err)
	}
	body, err := fetcher.Fetch(t.Context(), ocispec.Descriptor{MediaType: ocispec.MediaTypeImageLayerGzip,
		Digest: layerDigest, Size: int64(len(l.layer))})
	if err != nil {
		return "", err
	}
	defer func() { _ = body.Close() }()
	content, err := io.ReadAll(body)
	return string(content), err
}

type readerFunc func(p []byte) (int, error)

func (read readerFunc) Read(p []byte) (int, error) { return read(p) }

// silence is a connection that stays open and brings nothing.
func silence(ctx context.Context) io.Reader {
	return readerFunc(func([]byte) (int, error) {
		<-ctx.Done()
		return 0, ctx.Err()
	})
}

func TestALayerGoesOnFromTheByteItReachedWhenItsConnectionBreaksOrFallsSilent(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reset := readerFunc(func([]byte) (int, error) { return 0, syscall.ECONNRESET })
		link := &layerLink{layer: "0123456789"}
		link.answer = func(ctx context.Context, try int, rest string) (io.Reader, error) {
			switch try {
			case 1:
				return io.MultiReader(strings.NewReader(rest[:4]), reset), nil
			case 2, 3:
				return nil, syscall.ENETUNREACH
			case 4:
				return io.MultiReader(strings.NewReader(rest[:3]), silence(ctx)), nil
			default:
				return strings.NewReader(rest), nil
			}
		}
		content, err := link.pull(t)
		if err != nil || content != link.layer {
			t.Fatalf("the layer: %q, %v", content, err)
		}
		if want := []string{"", "bytes=4-", "bytes=4-", "bytes=4-", "bytes=7-"}; !slices.Equal(link.ranges, want) {
			t.Fatalf("asked for %q, want %q", link.ranges, want)
		}
	})
}

func TestALayerThatKeepsArrivingIsNeverCutOff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		link := &layerLink{layer: strings.Repeat("slow", 100)}
		link.answer = func(_ context.Context, _ int, rest string) (io.Reader, error) {
			return readerFunc(func(p []byte) (int, error) {
				if rest == "" {
					return 0, io.EOF
				}
				<-time.After(pullStall - time.Second)
				n := copy(p[:1], rest)
				rest = rest[n:]
				return n, nil
			}), nil
		}
		started := time.Now()
		content, err := link.pull(t)
		if err != nil || content != link.layer || len(link.ranges) != 1 {
			t.Fatalf("the layer: %d bytes in %d requests, %v", len(content), len(link.ranges), err)
		}
		if took := time.Since(started); took < 12*time.Hour {
			t.Fatalf("the layer took %s, which shows nothing", took)
		}
	})
}

func TestALayerThatStaysSilentFailsItsPull(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		link := &layerLink{layer: "0123456789"}
		link.answer = func(ctx context.Context, _ int, _ string) (io.Reader, error) { return silence(ctx), nil }
		started := time.Now()
		_, err := link.pull(t)
		if !errors.Is(err, io.ErrUnexpectedEOF) || time.Since(started) > 5*pullStall {
			t.Fatalf("a silent registry: %v after %s", err, time.Since(started))
		}
	})
}

func TestAPullThatWasStoppedDoesNotAskAgain(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		link := &layerLink{layer: "0123456789"}
		link.answer = func(ctx context.Context, _ int, _ string) (io.Reader, error) { return silence(ctx), nil }
		ctx, cancel := context.WithCancel(t.Context())
		time.AfterFunc(time.Second, cancel)
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://registry.example.com/layer", nil)
		if err != nil {
			t.Fatal(err)
		}
		response, err := resumingTransport{base: link}.RoundTrip(request)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = response.Body.Close() }()
		if _, err := io.ReadAll(response.Body); !errors.Is(err, context.Canceled) {
			t.Fatalf("a stopped pull: %v", err)
		}
	})
}
