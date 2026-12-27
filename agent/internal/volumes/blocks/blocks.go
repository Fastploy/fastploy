// Package blocks sends a volume's image from one Server to another in rounds: the first carries every written range,
// each later one the ranges that changed since. What a round brought is written out before the receiver answers it.
//
// A stream is a sequence of frames through zstd, each a kind, an offset and a length (17 bytes), some with data after:
//
//	begin    offset: the round the receiver holds, 0 for none; length: the volume's size
//	data     length bytes for offset
//	zero     length bytes from offset now read as zeros
//	round    offset: the round's number; length: 1 to read back what it wrote; then the SHA-256 of its frames and data
//	compare  the SHA-256 of the whole content (Digest)
//	end      the sender has nothing more
//
// The receiver answers every round, compare and end with a line of JSON, and stops at the first it cannot take.
package blocks

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"hash"
	"io"

	"github.com/fastploy/fastploy/agent/internal/volumes/image"
)

type kind byte

const (
	begin   kind = 'B'
	data    kind = 'D'
	zero    kind = 'Z'
	round   kind = 'R'
	compare kind = 'C'
	end     kind = 'E'
)

const (
	headerBytes = 17
	// chunk is the most one data frame carries, and the unit Digest leaves out when it is all zeros.
	chunk = 1 << 20
	// step is how much is copied between two looks at whether to go on, and how much the receiver leaves in memory
	// before it writes it out: more would push out what the Server's databases keep there.
	step = 128 << 20
)

type frame struct {
	kind           kind
	offset, length int64
}

func (f frame) encode() []byte {
	header := make([]byte, headerBytes)
	header[0] = byte(f.kind)
	binary.BigEndian.PutUint64(header[1:], uint64(f.offset))
	binary.BigEndian.PutUint64(header[9:], uint64(f.length))
	return header
}

func decode(header []byte) frame {
	return frame{kind: kind(header[0]), offset: int64(binary.BigEndian.Uint64(header[1:])),
		length: int64(binary.BigEndian.Uint64(header[9:]))}
}

// Summary is what a copy carried. Both sides answer the same.
type Summary struct {
	// Digest is the SHA-256 over every round's, in order.
	Digest string
	Rounds int
	// Bytes is the data of every round, LastBytes the last one's.
	Bytes, LastBytes int64
}

// tally builds the summary round by round.
type tally struct {
	Summary
	all hash.Hash
}

func newTally() *tally { return &tally{all: sha256.New()} }

func (t *tally) add(digest []byte, bytes int64) {
	t.all.Write(digest)
	t.Digest = hex.EncodeToString(t.all.Sum(nil))
	t.Rounds++
	t.Bytes += bytes
	t.LastBytes = bytes
}

// Content is an image as a copy reads it: Written answers the ranges that hold data, in order.
type Content interface {
	io.ReaderAt
	Written() ([]image.Range, error)
}

// Digest is the SHA-256 of what an image of size bytes holds: each chunk with its offset, the ones all zeros left out,
// so a hole and written zeros are the same.
func Digest(ctx context.Context, content Content, size int64) ([]byte, error) {
	written, err := content.Written()
	if err != nil {
		return nil, err
	}
	sum, buffer := sha256.New(), make([]byte, chunk)
	next := int64(0)
	for _, each := range written {
		for offset := max(next, each.Offset/chunk*chunk); offset < min(each.Offset+each.Length, size); offset += chunk {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			read := buffer[:min(chunk, size-offset)]
			if _, err := content.ReadAt(read, offset); err != nil && err != io.EOF {
				return nil, err
			}
			next = offset + chunk
			if !allZero(read) {
				sum.Write(frame{kind: data, offset: offset, length: int64(len(read))}.encode())
				sum.Write(read)
			}
		}
	}
	return sum.Sum(nil), nil
}

func allZero(bytes []byte) bool {
	for len(bytes) >= 8 {
		if binary.NativeEndian.Uint64(bytes) != 0 {
			return false
		}
		bytes = bytes[8:]
	}
	for _, each := range bytes {
		if each != 0 {
			return false
		}
	}
	return true
}
