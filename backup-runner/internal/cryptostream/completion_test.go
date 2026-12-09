package cryptostream

import (
	"bytes"
	"github.com/google/uuid"
	"io"
	"testing"
)

func TestAuthenticatedCompletion(t *testing.T) {
	id := uuid.New()
	for _, payload := range [][]byte{nil, []byte("backup"), bytes.Repeat([]byte("x"), chunkSize*2)} {
		var encrypted bytes.Buffer
		writer, _ := NewWriter(&encrypted, "key", id)
		if _, err := writer.Write(payload); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		ciphertext := encrypted.Bytes()
		read := func(data []byte, key string) ([]byte, error) {
			reader, err := NewReader(bytes.NewReader(data), key, id)
			if err != nil {
				return nil, err
			}
			return io.ReadAll(reader)
		}
		plain, err := read(ciphertext, "key")
		if err != nil || !bytes.Equal(plain, payload) {
			t.Fatalf("legitimate roundtrip: %v", err)
		}
		for _, end := range []int{headerSize, len(ciphertext) - 20, len(ciphertext) - 1} {
			if _, err := read(ciphertext[:end], "key"); err == nil {
				t.Fatalf("accepted truncation at %d", end)
			}
		}
		if _, err := read(ciphertext, "wrong-key"); err == nil {
			t.Fatal("accepted wrong key")
		}
		if _, err := read(append(append([]byte{}, ciphertext...), 1), "key"); err == nil {
			t.Fatal("accepted trailing data")
		}
	}
}

func TestReaderRejectsUnsupportedFormats(t *testing.T) {
	id := uuid.New()
	for _, version := range []string{"FPBACK01", "FPBACK03", "INVALID!"} {
		var ciphertext bytes.Buffer
		writer, err := NewWriter(&ciphertext, "key", id)
		if err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		copy(ciphertext.Bytes()[:8], version)
		if _, err := NewReader(bytes.NewReader(ciphertext.Bytes()), "key", id); err == nil {
			t.Fatalf("accepted unsupported format %s", version)
		}
	}
}

type emptyBeforeEOFReader struct {
	*bytes.Reader
	paused bool
}

func (r *emptyBeforeEOFReader) Read(data []byte) (int, error) {
	if r.Len() == 0 && !r.paused {
		r.paused = true
		return 0, nil
	}
	return r.Reader.Read(data)
}
func TestCompletionHandlesAnEmptyReadBeforeEOF(t *testing.T) {
	id := uuid.New()
	var data bytes.Buffer
	writer, _ := NewWriter(&data, "key", id)
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	reader, err := NewReader(&emptyBeforeEOFReader{Reader: bytes.NewReader(data.Bytes())}, "key", id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.ReadAll(reader); err != nil {
		t.Fatalf("rejected valid io.Reader behavior: %v", err)
	}
}
