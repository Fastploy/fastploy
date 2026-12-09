// SPDX-License-Identifier: Apache-2.0

package application

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
)

const (
	mongoOpMsg = 2013
	// mongoUnauthorized is the code MongoDB refuses a command with when the session has not authenticated.
	mongoUnauthorized = 13
	mongoMaxAnswer    = 1 << 20
)

// bsonEmbedded is a document bsonDocument writes as a field of another.
type bsonEmbedded []byte

// bsonDocument encodes name and value pairs as a BSON document. A value is a float64, an int32, a string, a bool, a
// []byte (binary, generic subtype) or a bsonEmbedded document: the types the runner's commands and the tests' answers
// use.
func bsonDocument(fields ...any) []byte {
	var body bytes.Buffer
	for index := 0; index+1 < len(fields); index += 2 {
		name := fields[index].(string) + "\x00"
		switch value := fields[index+1].(type) {
		case float64:
			body.WriteByte(0x01)
			body.WriteString(name)
			body.Write(binary.LittleEndian.AppendUint64(nil, math.Float64bits(value)))
		case int32:
			body.WriteByte(0x10)
			body.WriteString(name)
			body.Write(binary.LittleEndian.AppendUint32(nil, uint32(value)))
		case string:
			body.WriteByte(0x02)
			body.WriteString(name)
			body.Write(binary.LittleEndian.AppendUint32(nil, uint32(len(value)+1)))
			body.WriteString(value + "\x00")
		case bool:
			body.WriteByte(0x08)
			body.WriteString(name)
			if value {
				body.WriteByte(1)
			} else {
				body.WriteByte(0)
			}
		case []byte:
			body.WriteByte(0x05)
			body.WriteString(name)
			body.Write(binary.LittleEndian.AppendUint32(nil, uint32(len(value))))
			body.WriteByte(0)
			body.Write(value)
		case bsonEmbedded:
			body.WriteByte(0x03)
			body.WriteString(name)
			body.Write(value)
		default:
			panic(fmt.Sprintf("bsonDocument cannot encode %T", value))
		}
	}
	body.WriteByte(0)
	return append(binary.LittleEndian.AppendUint32(nil, uint32(4+body.Len())), body.Bytes()...)
}

// mongoMessage is an OP_MSG carrying the command document in its body section.
func mongoMessage(requestID uint32, command []byte) []byte {
	body := binary.LittleEndian.AppendUint32(nil, 0) // flagBits
	body = append(body, 0)                           // a body section
	body = append(body, command...)
	message := binary.LittleEndian.AppendUint32(nil, uint32(16+len(body)))
	message = binary.LittleEndian.AppendUint32(message, requestID)
	message = binary.LittleEndian.AppendUint32(message, 0) // responseTo
	message = binary.LittleEndian.AppendUint32(message, mongoOpMsg)
	return append(message, body...)
}

// readMongoAnswer reads one OP_MSG answer and returns its body section's document.
func readMongoAnswer(reader io.Reader) ([]byte, error) {
	header := make([]byte, 16)
	if _, err := io.ReadFull(reader, header); err != nil {
		return nil, fmt.Errorf("no answer: %w", err)
	}
	length := binary.LittleEndian.Uint32(header)
	if opCode := binary.LittleEndian.Uint32(header[12:]); opCode != mongoOpMsg || length < 16+5+5 || length > mongoMaxAnswer {
		return nil, fmt.Errorf("an unexpected answer: opCode %d, %d bytes", opCode, length)
	}
	body := make([]byte, length-16)
	if _, err := io.ReadFull(reader, body); err != nil {
		return nil, fmt.Errorf("an unreadable answer: %w", err)
	}
	if body[4] != 0 {
		return nil, errors.New("an answer without a body section")
	}
	return body[5:], nil
}

// bsonFields calls visit with each top-level field of the document, its type and its value's bytes.
func bsonFields(document []byte, visit func(kind byte, name string, value []byte)) error {
	if len(document) < 5 || int(binary.LittleEndian.Uint32(document)) != len(document) {
		return errors.New("a document of the wrong length")
	}
	rest := document[4 : len(document)-1]
	for len(rest) > 0 {
		kind := rest[0]
		end := bytes.IndexByte(rest[1:], 0)
		if end < 0 {
			return errors.New("an unterminated field name")
		}
		name := string(rest[1 : 1+end])
		value := rest[2+end:]
		size, err := bsonValueSize(kind, value)
		if err != nil {
			return err
		}
		if size < 0 || size > len(value) {
			return errors.New("a field longer than its document")
		}
		visit(kind, name, value[:size])
		rest = rest[2+end+size:]
	}
	return nil
}

// mongoCommandResult reads a command answer's ok, code and errmsg fields, skipping the others.
func mongoCommandResult(document []byte) (ok bool, code int64, message string, err error) {
	err = bsonFields(document, func(kind byte, name string, value []byte) {
		switch name {
		case "ok":
			ok = bsonNumber(kind, value) == 1
		case "code":
			code = int64(bsonNumber(kind, value))
		case "errmsg":
			message = bsonString(kind, value)
		}
	})
	return ok, code, message, err
}

func bsonValueSize(kind byte, value []byte) (int, error) {
	switch kind {
	case 0x01, 0x09, 0x11, 0x12: // double, datetime, timestamp, int64
		return 8, nil
	case 0x02, 0x0D, 0x0E: // string, JavaScript, symbol
		if len(value) < 4 {
			return 0, errors.New("a truncated string")
		}
		return 4 + int(int32(binary.LittleEndian.Uint32(value))), nil
	case 0x03, 0x04: // document, array
		if len(value) < 4 {
			return 0, errors.New("a truncated document")
		}
		return int(int32(binary.LittleEndian.Uint32(value))), nil
	case 0x05: // binary
		if len(value) < 4 {
			return 0, errors.New("a truncated binary")
		}
		return 5 + int(int32(binary.LittleEndian.Uint32(value))), nil
	case 0x07: // ObjectId
		return 12, nil
	case 0x08: // bool
		return 1, nil
	case 0x0A, 0x06, 0xFF, 0x7F: // null, undefined, min key, max key
		return 0, nil
	case 0x10: // int32
		return 4, nil
	case 0x13: // decimal128
		return 16, nil
	default:
		return 0, fmt.Errorf("an unexpected field type 0x%02x", kind)
	}
}

func bsonNumber(kind byte, value []byte) float64 {
	switch kind {
	case 0x01:
		return math.Float64frombits(binary.LittleEndian.Uint64(value))
	case 0x10:
		return float64(int32(binary.LittleEndian.Uint32(value)))
	case 0x12:
		return float64(int64(binary.LittleEndian.Uint64(value)))
	case 0x08:
		if value[0] == 1 {
			return 1
		}
	}
	return 0
}

// bsonString is a string field's value, or "" for a field of another type.
func bsonString(kind byte, value []byte) string {
	if kind != 0x02 || len(value) < 5 {
		return ""
	}
	return string(value[4 : len(value)-1])
}

// bsonBinary is a binary field's data, or nil for a field of another type.
func bsonBinary(kind byte, value []byte) []byte {
	if kind != 0x05 || len(value) < 5 {
		return nil
	}
	return value[5:]
}
