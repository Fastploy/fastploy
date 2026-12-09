// SPDX-License-Identifier: Apache-2.0
// Adapted from Databasus. Modified by Fastploy for a self-describing,
// Cluster-local artifact stream.

package cryptostream

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"

	"github.com/google/uuid"
	"golang.org/x/crypto/pbkdf2"
)

const (
	magic            = "FPBACK02"
	saltSize         = 32
	nonceSize        = 12
	headerSize       = len(magic) + saltSize + nonceSize
	chunkSize        = 1024 * 1024
	keySize          = 32
	pbkdf2Iterations = 100_000
	gcmTagSize       = 16
)

var ErrAuthentication = errors.New("backup authentication failed")

type Writer struct {
	destination io.Writer
	aead        cipher.AEAD
	buffer      []byte
	baseNonce   [nonceSize]byte
	header      [headerSize]byte
	chunkIndex  uint64
	wroteHeader bool
	closed      bool
}

func NewWriter(destination io.Writer, recoveryKey string, artifactID uuid.UUID) (*Writer, error) {
	if destination == nil {
		return nil, errors.New("destination is required")
	}
	if recoveryKey == "" {
		return nil, errors.New("recovery key is required")
	}

	var salt [saltSize]byte
	if _, err := rand.Read(salt[:]); err != nil {
		return nil, fmt.Errorf("generate salt: %w", err)
	}
	var nonce [nonceSize]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return nil, fmt.Errorf("generate nonce: %w", err)
	}

	aead, err := newAEAD(recoveryKey, artifactID, salt[:])
	if err != nil {
		return nil, err
	}

	writer := &Writer{
		destination: destination,
		aead:        aead,
		buffer:      make([]byte, 0, chunkSize),
		baseNonce:   nonce,
	}
	copy(writer.header[:len(magic)], magic)
	copy(writer.header[len(magic):len(magic)+saltSize], salt[:])
	copy(writer.header[len(magic)+saltSize:], nonce[:])

	return writer, nil
}

func (w *Writer) Write(data []byte) (int, error) {
	if w.closed {
		return 0, errors.New("encryption stream is closed")
	}
	if err := w.writeHeader(); err != nil {
		return 0, err
	}

	w.buffer = append(w.buffer, data...)
	for len(w.buffer) >= chunkSize {
		if err := w.writeChunk(w.buffer[:chunkSize]); err != nil {
			return 0, err
		}
		w.buffer = w.buffer[chunkSize:]
	}

	return len(data), nil
}

func (w *Writer) Close() error {
	if w.closed {
		return nil
	}
	w.closed = true

	if err := w.writeHeader(); err != nil {
		return err
	}
	if len(w.buffer) > 0 {
		if err := w.writeChunk(w.buffer); err != nil {
			return err
		}
	}
	w.buffer = nil
	return w.writeChunk(nil)
}

func (w *Writer) writeHeader() error {
	if w.wroteHeader {
		return nil
	}
	if _, err := w.destination.Write(w.header[:]); err != nil {
		return fmt.Errorf("write encryption header: %w", err)
	}
	w.wroteHeader = true
	return nil
}

func (w *Writer) writeChunk(plaintext []byte) error {
	nonce := chunkNonce(w.baseNonce, w.chunkIndex)
	aad := chunkAAD(w.header[:], w.chunkIndex)
	ciphertext := w.aead.Seal(nil, nonce[:], plaintext, aad)
	if len(ciphertext) > chunkSize+gcmTagSize {
		return errors.New("encrypted chunk exceeds format limit")
	}

	var length [4]byte
	binary.BigEndian.PutUint32(length[:], uint32(len(ciphertext)))
	if _, err := w.destination.Write(length[:]); err != nil {
		return fmt.Errorf("write encrypted chunk length: %w", err)
	}
	if _, err := w.destination.Write(ciphertext); err != nil {
		return fmt.Errorf("write encrypted chunk: %w", err)
	}
	w.chunkIndex++
	return nil
}

type Reader struct {
	source     io.Reader
	aead       cipher.AEAD
	buffer     []byte
	baseNonce  [nonceSize]byte
	header     [headerSize]byte
	chunkIndex uint64
	eof        bool
}

func NewReader(source io.Reader, recoveryKey string, artifactID uuid.UUID) (*Reader, error) {
	if source == nil {
		return nil, errors.New("source is required")
	}
	if recoveryKey == "" {
		return nil, errors.New("recovery key is required")
	}

	reader := &Reader{source: source}
	if _, err := io.ReadFull(source, reader.header[:]); err != nil {
		return nil, fmt.Errorf("read encryption header: %w", err)
	}
	version := string(reader.header[:len(magic)])
	if version != magic {
		return nil, errors.New("unsupported backup encryption format")
	}

	salt := reader.header[len(magic) : len(magic)+saltSize]
	copy(reader.baseNonce[:], reader.header[len(magic)+saltSize:])
	aead, err := newAEAD(recoveryKey, artifactID, salt)
	if err != nil {
		return nil, err
	}
	reader.aead = aead
	return reader, nil
}

func (r *Reader) Read(destination []byte) (int, error) {
	if len(destination) == 0 {
		return 0, nil
	}
	for len(r.buffer) < len(destination) && !r.eof {
		if err := r.readChunk(); err != nil {
			if errors.Is(err, io.EOF) {
				r.eof = true
				break
			}
			return 0, err
		}
	}
	if len(r.buffer) == 0 {
		return 0, io.EOF
	}

	n := copy(destination, r.buffer)
	r.buffer = r.buffer[n:]
	return n, nil
}

func (r *Reader) readChunk() error {
	var length [4]byte
	if _, err := io.ReadFull(r.source, length[:]); err != nil {
		return fmt.Errorf("%w: missing authenticated completion", ErrAuthentication)
	}
	ciphertextSize := binary.BigEndian.Uint32(length[:])
	if ciphertextSize < gcmTagSize || ciphertextSize > chunkSize+gcmTagSize {
		return fmt.Errorf("invalid encrypted chunk length: %d", ciphertextSize)
	}

	ciphertext := make([]byte, ciphertextSize)
	if _, err := io.ReadFull(r.source, ciphertext); err != nil {
		return fmt.Errorf("read encrypted chunk: %w", err)
	}
	nonce := chunkNonce(r.baseNonce, r.chunkIndex)
	aad := chunkAAD(r.header[:], r.chunkIndex)
	plaintext, err := r.aead.Open(nil, nonce[:], ciphertext, aad)
	if err != nil {
		return fmt.Errorf("%w: artifact is corrupt, truncated, reordered, or uses the wrong key", ErrAuthentication)
	}
	if len(plaintext) == 0 {
		var trailing [1]byte
		n, err := io.ReadFull(r.source, trailing[:])
		if n != 0 || err != io.EOF {
			return fmt.Errorf("%w: trailing backup data", ErrAuthentication)
		}
		return io.EOF
	}
	r.buffer = append(r.buffer, plaintext...)
	r.chunkIndex++
	return nil
}

func newAEAD(recoveryKey string, artifactID uuid.UUID, salt []byte) (cipher.AEAD, error) {
	material := append([]byte(recoveryKey+":"), artifactID[:]...)
	key := pbkdf2.Key(material, salt, pbkdf2Iterations, keySize, sha256.New)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("create AES cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("create AES-GCM cipher: %w", err)
	}
	return aead, nil
}

func chunkNonce(base [nonceSize]byte, index uint64) [nonceSize]byte {
	nonce := base
	binary.BigEndian.PutUint64(nonce[4:], index)
	return nonce
}

func chunkAAD(header []byte, index uint64) []byte {
	aad := make([]byte, len(header)+8)
	copy(aad, header)
	binary.BigEndian.PutUint64(aad[len(header):], index)
	return aad
}
