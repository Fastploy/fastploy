package blocks

import (
	"bufio"
	"bytes"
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
)

// drainWait is how long a receiver that refused keeps reading, so its answer reaches the sender before the connection
// closes on data still on its way.
const drainWait = 10 * time.Second

// Target is the image a copy is written into (image.Received).
type Target interface {
	Content
	io.WriterAt
	Punch(offset, length int64) error
	// Sync writes the image out and drops it from memory, so what is read next is what the disk holds.
	Sync() error
	// Begin starts the round after from; Confirm records that a round is on the disk whole.
	Begin(from int, size int64) error
	Confirm(round int) error
	// Wanted is asked every step and may end the copy.
	Wanted() error
}

type receiver struct {
	in     io.Reader
	target Target
	buffer []byte
	got    *tally
	size   int64
	// sum, bytes and wrote are the round's under way: wrote its frames, to read back.
	sum     hash.Hash
	bytes   int64
	wrote   []frame
	unsaved int64
	began   bool
}

// Receive writes the rounds a sender sends into target and answers each, until the sender ends; finish then runs before
// the last answer.
func Receive(ctx context.Context, connection net.Conn, target Target, finish func() error) (Summary, error) {
	in, err := zstd.NewReader(bufio.NewReaderSize(connection, chunk), zstd.WithDecoderConcurrency(1))
	if err != nil {
		return Summary{}, err
	}
	defer in.Close()
	r := &receiver{in: in, target: target, buffer: make([]byte, chunk), got: newTally()}
	for {
		ended, asked, err := r.next(ctx)
		if ended && err == nil {
			err = finish()
		}
		if err != nil {
			refuse(connection, err)
			return Summary{}, err
		}
		if asked {
			if err := reply(connection, answer{}); err != nil {
				return Summary{}, fmt.Errorf("the sender did not hear the answer: %w", err)
			}
		}
		if ended {
			return r.got.Summary, nil
		}
	}
}

func reply(connection net.Conn, each answer) error {
	line, err := json.Marshal(each)
	if err != nil {
		return err
	}
	_, err = connection.Write(append(line, '\n'))
	return err
}

func refuse(connection net.Conn, reason error) {
	if reply(connection, answer{Error: reason.Error()}) != nil {
		return
	}
	_ = connection.SetReadDeadline(time.Now().Add(drainWait))
	_, _ = io.Copy(io.Discard, connection)
}

// next takes one frame; asked is one the sender waits for an answer to.
func (r *receiver) next(ctx context.Context) (ended, asked bool, err error) {
	if err := ctx.Err(); err != nil {
		return false, false, err
	}
	header := r.buffer[:headerBytes]
	if _, err := io.ReadFull(r.in, header); err != nil {
		return false, false, fmt.Errorf("the sender went away: %w", err)
	}
	each := decode(header)
	if !r.began && (each.kind == data || each.kind == zero || each.kind == round) {
		return false, false, fmt.Errorf("a %q frame outside a round", each.kind)
	}
	switch each.kind {
	case begin:
		return false, false, r.begin(each)
	case data, zero:
		return false, false, r.write(each)
	case round:
		return false, true, r.confirm(ctx, each)
	case compare:
		return false, true, r.compare(ctx, each.length)
	case end:
		if r.began {
			return true, true, errors.New("the copy ended within a round")
		}
		return true, true, nil
	}
	return false, false, fmt.Errorf("a frame of kind %q is none this Agent knows", each.kind)
}

func (r *receiver) begin(each frame) error {
	if r.began {
		return errors.New("a round began within another")
	}
	if err := r.target.Begin(int(each.offset), each.length); err != nil {
		return err
	}
	r.began, r.size = true, each.length
	r.sum, r.bytes, r.wrote = sha256.New(), 0, r.wrote[:0]
	return nil
}

func (r *receiver) write(each frame) error {
	if each.offset < 0 || each.length <= 0 || each.length > r.size-each.offset {
		return fmt.Errorf("the range %d+%d is outside the volume's %d bytes", each.offset, each.length, r.size)
	}
	r.sum.Write(each.encode())
	r.wrote = append(r.wrote, each)
	if each.kind == zero {
		return r.target.Punch(each.offset, each.length)
	}
	if each.length > chunk {
		return fmt.Errorf("a frame of %d bytes is over the largest", each.length)
	}
	content := r.buffer[:each.length]
	if _, err := io.ReadFull(r.in, content); err != nil {
		return fmt.Errorf("the sender went away: %w", err)
	}
	r.sum.Write(content)
	if _, err := r.target.WriteAt(content, each.offset); err != nil {
		return err
	}
	r.bytes += each.length
	r.unsaved += each.length
	if r.unsaved < step {
		return nil
	}
	r.unsaved = 0
	return errors.Join(r.target.Wanted(), r.target.Sync())
}

func (r *receiver) confirm(ctx context.Context, each frame) error {
	digest, err := r.digest()
	if err != nil {
		return err
	}
	if !bytes.Equal(digest, r.sum.Sum(nil)) {
		return errors.New("the round arrived otherwise than it was sent")
	}
	if err := errors.Join(r.target.Wanted(), r.target.Sync()); err != nil {
		return err
	}
	if each.length == 1 {
		if err := r.readBack(ctx, digest); err != nil {
			return err
		}
	}
	if err := r.target.Confirm(int(each.offset)); err != nil {
		return err
	}
	r.began, r.unsaved = false, 0
	r.got.add(digest, r.bytes)
	return nil
}

func (r *receiver) digest() ([]byte, error) {
	digest := make([]byte, sha256.Size)
	if _, err := io.ReadFull(r.in, digest); err != nil {
		return nil, fmt.Errorf("the sender went away: %w", err)
	}
	return digest, nil
}

// readBack checks what the round wrote as the disk now holds it.
func (r *receiver) readBack(ctx context.Context, want []byte) error {
	sum := sha256.New()
	for _, each := range r.wrote {
		sum.Write(each.encode())
		for offset := each.offset; offset < each.offset+each.length; offset += chunk {
			if err := ctx.Err(); err != nil {
				return err
			}
			read := r.buffer[:min(chunk, each.offset+each.length-offset)]
			if _, err := r.target.ReadAt(read, offset); err != nil && err != io.EOF {
				return err
			}
			if each.kind == zero {
				if !allZero(read) {
					return fmt.Errorf("the disk kept data at %d that is gone from the volume", offset)
				}
				continue
			}
			sum.Write(read)
		}
	}
	if !bytes.Equal(sum.Sum(nil), want) {
		return errors.New("the disk holds other data than was written to it")
	}
	return nil
}

func (r *receiver) compare(ctx context.Context, size int64) error {
	if r.began {
		return errors.New("a compare within a round")
	}
	got, err := Digest(ctx, r.target, size)
	if err != nil {
		return err
	}
	want, err := r.digest()
	if err != nil {
		return err
	}
	if !bytes.Equal(got, want) {
		return errors.New("the copy differs from the volume")
	}
	return nil
}
