// SPDX-License-Identifier: Apache-2.0

package pipeline

import (
	"errors"
	"io"

	"github.com/klauspost/compress/zstd"
)

type Codec string

const (
	CodecNone Codec = "NONE"
	CodecZstd Codec = "ZSTD"
)

func (c Codec) encoder(destination io.Writer) (io.WriteCloser, error) {
	switch c {
	case "", CodecNone:
		return nopWriteCloser{destination}, nil
	case CodecZstd:
		return zstd.NewWriter(destination, zstd.WithEncoderLevel(zstd.SpeedDefault))
	default:
		return nil, errors.New("unsupported backup codec")
	}
}

func (c Codec) decoder(source io.Reader) (io.ReadCloser, error) {
	switch c {
	case "", CodecNone:
		return io.NopCloser(source), nil
	case CodecZstd:
		decoder, err := zstd.NewReader(source)
		if err != nil {
			return nil, err
		}
		return decoder.IOReadCloser(), nil
	default:
		return nil, errors.New("unsupported backup codec")
	}
}

type nopWriteCloser struct{ io.Writer }

func (nopWriteCloser) Close() error { return nil }
