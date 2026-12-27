package blocks

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math/rand/v2"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

// memory is an image in memory: what a sender reads, and what a receiver writes with its round.
type memory struct {
	content []byte
	round   int
	// rot changes what the disk kept of a write, unwanted ends the copy.
	rot      func([]byte)
	unwanted error
	syncs    int
}

func (m *memory) ReadAt(data []byte, offset int64) (int, error) {
	return bytes.NewReader(m.content).ReadAt(data, offset)
}

func (m *memory) Written() ([]image.Range, error) {
	return []image.Range{{Offset: 0, Length: int64(len(m.content))}}, nil
}

func (m *memory) WriteAt(data []byte, offset int64) (int, error) {
	return copy(m.content[offset:], data), nil
}

func (m *memory) Punch(offset, length int64) error {
	clear(m.content[offset : offset+length])
	return nil
}

func (m *memory) Sync() error {
	m.syncs++
	if m.rot != nil {
		m.rot(m.content)
	}
	return nil
}

func (m *memory) Begin(from int, size int64) error {
	if from != m.round {
		return errors.New("another round is here")
	}
	m.round = -1
	m.content = append(m.content, make([]byte, max(0, int(size)-len(m.content)))...)
	return nil
}

func (m *memory) Confirm(round int) error { m.round = round; return nil }
func (m *memory) Wanted() error           { return m.unwanted }

type received struct {
	summary Summary
	err     error
}

// copying joins a sender to a receiver that writes into target.
func copying(t *testing.T, target Target) (*Sender, chan received) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	near, err := net.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	far, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan received, 1)
	go func() {
		defer far.Close()
		summary, err := Receive(t.Context(), far, target, func() error { return nil })
		done <- received{summary, err}
	}()
	sender, err := NewSender(near)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sender.Close(); near.Close() })
	return sender, done
}

func noise(size int) []byte {
	content := make([]byte, size)
	random := rand.New(rand.NewPCG(3, 4))
	for index := range content {
		content[index] = byte(random.Uint32())
	}
	return content
}

func whole(content []byte) []image.Range {
	return []image.Range{{Offset: 0, Length: int64(len(content))}}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestRoundsBringTheImageToTheLastState(t *testing.T) {
	target := &memory{}
	sender, done := copying(t, target)
	source := noise(5*chunk + 4096)
	clear(source[2*chunk : 3*chunk])
	size := int64(len(source))
	must(t, sender.Round(t.Context(), 0, bytes.NewReader(source), size, whole(source), false))
	must(t, sender.Compare(t.Context(), &memory{content: source}, size))

	copy(source[chunk-10:], "written while it was copied")
	clear(source[4*chunk : 5*chunk])
	must(t, sender.Round(t.Context(), 1, bytes.NewReader(source), size, []image.Range{
		{Offset: chunk - 4096, Length: 8192}, {Offset: 4 * chunk, Length: chunk, Zero: true}}, true))
	sent, err := sender.End(t.Context())
	must(t, err)
	got := <-done
	must(t, got.err)
	if !bytes.Equal(target.content, source) {
		t.Fatal("the copy differs")
	}
	if sent != got.summary || sent.Rounds != 2 || sent.LastBytes != 8192 || sent.Bytes != 4*chunk+4096+8192 ||
		len(sent.Digest) != 64 {
		t.Fatalf("sent %+v, received %+v", sent, got.summary)
	}
}

// Everything that can go wrong ends the copy on both sides, and the sender says what the receiver found.
func TestACopyThatWentWrongSaysWhy(t *testing.T) {
	source := noise(3 * chunk)
	size := int64(len(source))
	first := func(t *testing.T, sender *Sender) error {
		return sender.Round(t.Context(), 0, bytes.NewReader(source), size, whole(source), true)
	}
	for want, test := range map[string]struct {
		target *memory
		send   func(*testing.T, *Sender) error
	}{
		"the disk holds other data": {&memory{rot: func(content []byte) { content[chunk+7] ^= 1 }}, first},
		"another round is here":     {&memory{round: 4}, first},
		"the volume was deleted":    {&memory{unwanted: errors.New("the volume was deleted")}, first},
		"the copy differs from the volume": {&memory{}, func(t *testing.T, sender *Sender) error {
			must(t, first(t, sender))
			other := bytes.Clone(source)
			other[size-1] ^= 1
			return sender.Compare(t.Context(), &memory{content: other}, size)
		}},
		"the disk kept data": {&memory{}, func(t *testing.T, sender *Sender) error {
			must(t, first(t, sender))
			return sender.Round(t.Context(), 1, bytes.NewReader(source), size,
				[]image.Range{{Offset: 0, Length: 4096, Zero: true}}, true)
		}},
		"outside the volume": {&memory{}, func(t *testing.T, sender *Sender) error {
			return sender.Round(t.Context(), 0, bytes.NewReader(source), chunk, whole(source), false)
		}},
	} {
		t.Run(want, func(t *testing.T) {
			if want == "the disk kept data" {
				test.target.rot = func(content []byte) { content[1] = 7 }
				source[1] = 7
			}
			sender, done := copying(t, test.target)
			err := test.send(t, sender)
			if err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("the sender said %v", err)
			}
			if got := <-done; got.err == nil || !strings.Contains(got.err.Error(), want) {
				t.Errorf("the receiver said %v", got.err)
			}
		})
	}
}

func TestASenderStopsWhenAskedNotToGoOn(t *testing.T) {
	sender, done := copying(t, &memory{})
	asked := 0
	sender.GoOn = func() error {
		if asked++; asked == 2 {
			return errors.New("the disk runs full")
		}
		return nil
	}
	size := int64(3 * step)
	err := sender.Round(t.Context(), 0, endless{}, size, []image.Range{{Offset: 0, Length: size}}, false)
	if err == nil || err.Error() != "the disk runs full" || asked != 2 {
		t.Fatalf("asked %d times: %v", asked, err)
	}
	must(t, sender.connection.Close())
	if got := <-done; got.err == nil {
		t.Fatal("the receiver took half a round")
	}
}

type endless struct{}

func (endless) ReadAt(data []byte, _ int64) (int, error) {
	data[0] = 1
	return len(data), nil
}

func TestTheReceiverGoingAwayEndsTheSender(t *testing.T) {
	near, far := net.Pipe()
	sender, err := NewSender(near)
	must(t, err)
	go func() {
		_, _ = io.ReadFull(far, make([]byte, 10))
		_ = far.Close()
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	if err := sender.Round(ctx, 0, endless{}, 4*chunk, []image.Range{{Offset: 0, Length: 4 * chunk}}, false); err ==
		nil || ctx.Err() != nil {
		t.Fatalf("got %v", err)
	}
}

func TestTheDigestIsOfTheContentNotOfItsHoles(t *testing.T) {
	content := noise(3 * chunk)
	clear(content[chunk : 2*chunk])
	size := int64(len(content))
	full, err := Digest(t.Context(), &memory{content: content}, size)
	must(t, err)
	sparse, err := Digest(t.Context(), holed{&memory{content: content}, []image.Range{{Offset: 0, Length: 4096},
		{Offset: 4096, Length: chunk - 4096}, {Offset: 2*chunk + 8192, Length: 4096}}}, size)
	must(t, err)
	if !bytes.Equal(full, sparse) {
		t.Fatal("written zeros and a hole differ")
	}
	content[2*chunk] ^= 1
	if changed, err := Digest(t.Context(), &memory{content: content}, size); err != nil || bytes.Equal(full, changed) {
		t.Fatalf("one byte changed nothing, %v", err)
	}
}

type holed struct {
	*memory
	ranges []image.Range
}

func (h holed) Written() ([]image.Range, error) { return h.ranges, nil }
