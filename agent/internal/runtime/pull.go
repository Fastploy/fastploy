package runtime

import (
	"context"
	"io"
	"net/http"
	"time"

	"github.com/containerd/containerd/v2/core/remotes/docker"
)

const (
	// pullStall is how long a layer's download may receive nothing before it is asked for again, and how long that
	// request keeps trying while the registry can't be reached.
	pullStall = 2 * time.Minute
	// resumeEvery is the wait between two of those tries.
	resumeEvery = 2 * time.Second
)

// pullClient is what every pull reads its registries with.
var pullClient = &http.Client{Transport: resumingTransport{base: docker.DefaultHTTPTransport(nil)}}

// resumingTransport bounds a layer's silence, never its time: a 3 GB layer takes hours on a slow link and must arrive
// all the same. A body that receives nothing for pullStall, or whose connection breaks, ends in io.ErrUnexpectedEOF,
// the one error after which containerd asks for the rest of the layer from the byte it reached; it gives up after four
// tries in a row that bring nothing. While the Server's own network is away that request would fail at once, so it
// keeps trying for pullStall.
type resumingTransport struct{ base http.RoundTripper }

func (t resumingTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	ctx, cancel := context.WithCancel(request.Context())
	started := time.Now()
	response, err := t.base.RoundTrip(request.WithContext(ctx))
	resumes := request.Header.Get("Range") != ""
	for err != nil && resumes && time.Since(started) < pullStall && sleep(ctx, resumeEvery) {
		response, err = t.base.RoundTrip(request.WithContext(ctx))
	}
	if err != nil {
		cancel()
		return nil, err
	}
	response.Body = &watchedBody{ReadCloser: response.Body, pull: request.Context(), cancel: cancel}
	return response, nil
}

// watchedBody is a response's body that ends once a read of it waited pullStall.
type watchedBody struct {
	io.ReadCloser
	// pull is the pull's own context: an error after it ended is no broken connection.
	pull   context.Context
	cancel context.CancelFunc
}

func (b *watchedBody) Read(p []byte) (int, error) {
	// Only while a read waits: the time containerd takes to write what it read is no silence of the registry.
	stall := time.AfterFunc(pullStall, b.cancel)
	n, err := b.ReadCloser.Read(p)
	stall.Stop()
	if err != nil && err != io.EOF && b.pull.Err() == nil {
		err = io.ErrUnexpectedEOF
	}
	return n, err
}

func (b *watchedBody) Close() error {
	defer b.cancel()
	return b.ReadCloser.Close()
}
