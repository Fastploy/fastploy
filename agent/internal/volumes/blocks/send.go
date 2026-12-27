package blocks

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"net"
	"time"

	"github.com/klauspost/compress/zstd"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

const (
	// answerWait bounds one answer: the receiver writes a round out, or reads its whole image back, before it.
	answerWait = 4 * time.Hour
	// reasonWait is how long a sender whose connection broke waits for why.
	reasonWait = 2 * time.Second
)

type answer struct {
	Error string `json:"error,omitempty"`
}

// Sender sends rounds over a connection whose handshake is done.
type Sender struct {
	connection net.Conn
	out        *zstd.Encoder
	answers    chan answer
	buffer     []byte
	sent       *tally
	// GoOn is asked every step of a round and may end the copy.
	GoOn func() error
}

func NewSender(connection net.Conn) (*Sender, error) {
	// One core at most: the Server's Apps keep running beside the copy.
	out, err := zstd.NewWriter(connection, zstd.WithEncoderLevel(zstd.SpeedFastest), zstd.WithEncoderConcurrency(1))
	if err != nil {
		return nil, err
	}
	sender := &Sender{connection: connection, out: out, answers: make(chan answer, 1), buffer: make([]byte, chunk),
		sent: newTally(), GoOn: func() error { return nil }}
	go sender.listen()
	return sender, nil
}

// listen reads the answers. One that refuses closes the connection, so a round under way stops at once.
func (s *Sender) listen() {
	defer close(s.answers)
	lines := json.NewDecoder(bufio.NewReader(s.connection))
	for {
		var each answer
		if err := lines.Decode(&each); err != nil {
			return
		}
		s.answers <- each
		if each.Error != "" {
			_ = s.connection.Close()
			return
		}
	}
}

// Round sends the ranges of content that differ from the state of round from, as round from+1. readBack has the receiver
// read what it wrote back from its disk before it answers.
func (s *Sender) Round(ctx context.Context, from int, content io.ReaderAt, size int64, ranges []image.Range,
	readBack bool) error {
	sum := sha256.New()
	if err := s.frame(frame{kind: begin, offset: int64(from), length: size}, nil, nil); err != nil {
		return err
	}
	var bytes, read, looked int64
	for _, each := range ranges {
		if each.Zero {
			if err := s.frame(frame{kind: zero, offset: each.Offset, length: each.Length}, nil, sum); err != nil {
				return err
			}
			continue
		}
		for offset := each.Offset; offset < each.Offset+each.Length; offset += chunk {
			if read-looked >= step {
				looked = read
				if err := s.GoOn(); err != nil {
					return err
				}
			}
			piece := s.buffer[:min(chunk, each.Offset+each.Length-offset)]
			sent, err := s.piece(ctx, content, offset, piece, sum)
			if err != nil {
				return err
			}
			read += int64(len(piece))
			bytes += sent
		}
	}
	check := int64(0)
	if readBack {
		check = 1
	}
	digest := sum.Sum(nil)
	if err := s.ask(ctx, frame{kind: round, offset: int64(from) + 1, length: check}, digest); err != nil {
		return err
	}
	s.sent.add(digest, bytes)
	return nil
}

// piece sends one piece of the image, as a zero frame when it reads as zeros, and answers the data that went.
func (s *Sender) piece(ctx context.Context, content io.ReaderAt, offset int64, piece []byte, sum hash.Hash) (int64,
	error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if _, err := content.ReadAt(piece, offset); err != nil {
		return 0, err
	}
	length := int64(len(piece))
	if allZero(piece) {
		return 0, s.frame(frame{kind: zero, offset: offset, length: length}, nil, sum)
	}
	return length, s.frame(frame{kind: data, offset: offset, length: length}, piece, sum)
}

// Compare has the receiver check that its whole image holds what content does. Both read theirs at the same time.
func (s *Sender) Compare(ctx context.Context, content Content, size int64) error {
	if err := s.frame(frame{kind: compare, length: size}, nil, nil); err != nil {
		return err
	}
	if err := s.out.Flush(); err != nil {
		return s.because(err)
	}
	digest, err := Digest(ctx, content, size)
	if err != nil {
		return err
	}
	return s.ask(ctx, frame{}, digest)
}

// End tells the receiver that nothing follows, and answers what was sent once the receiver finished.
func (s *Sender) End(ctx context.Context) (Summary, error) {
	err := s.ask(ctx, frame{kind: end}, nil)
	return s.sent.Summary, err
}

// Sent is what the rounds so far carried.
func (s *Sender) Sent() Summary { return s.sent.Summary }

// Close lets go of the compressor. The connection is its caller's.
func (s *Sender) Close() { _ = s.out.Close() }

func (s *Sender) frame(each frame, content []byte, sum hash.Hash) error {
	header := each.encode()
	for _, part := range [][]byte{header, content} {
		if sum != nil {
			sum.Write(part)
		}
		if _, err := s.out.Write(part); err != nil {
			return s.because(err)
		}
	}
	return nil
}

// ask sends a frame, none when it has no kind, and what belongs to it, then waits for the answer.
func (s *Sender) ask(ctx context.Context, each frame, content []byte) error {
	if each.kind != 0 {
		if err := s.frame(each, nil, nil); err != nil {
			return err
		}
	}
	if _, err := s.out.Write(content); err != nil {
		return s.because(err)
	}
	if err := s.out.Flush(); err != nil {
		return s.because(err)
	}
	return s.answered(ctx, answerWait)
}

func (s *Sender) answered(ctx context.Context, wait time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(wait):
		return fmt.Errorf("the receiver did not answer within %s", wait)
	case got, open := <-s.answers:
		switch {
		case !open:
			return errors.New("the receiver went away")
		case got.Error != "":
			return fmt.Errorf("the receiver refused the copy: %s", got.Error)
		}
		return nil
	}
}

// because is why a write failed: what the receiver said before it closed the connection, when it did.
func (s *Sender) because(err error) error {
	select {
	case got := <-s.answers:
		if got.Error != "" {
			return fmt.Errorf("the receiver refused the copy: %s", got.Error)
		}
	case <-time.After(reasonWait):
	}
	return err
}
