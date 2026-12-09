// SPDX-License-Identifier: Apache-2.0

package application

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"time"
)

const (
	mongoOpMsg = 2013
	// mongoUnauthorized is the code MongoDB refuses a command with when the session has not authenticated.
	mongoUnauthorized = 13
	mongoMaxAnswer    = 1 << 20
)

// probeMongoDBDemandsAuthentication sends listDatabases without authenticating. The MongoDB image's setup server
// answers it, as it runs without authentication while it creates the user; the server that follows it refuses it as
// Unauthorized.
func probeMongoDBDemandsAuthentication(ctx context.Context, dialer *net.Dialer, address string, answerTimeout time.Duration) error {
	connection, err := dialer.DialContext(ctx, "tcp", address)
	if err != nil {
		return err
	}
	defer connection.Close()
	deadline := time.Now().Add(answerTimeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	if err := connection.SetDeadline(deadline); err != nil {
		return err
	}
	if _, err := connection.Write(mongoListDatabases()); err != nil {
		return err
	}
	answer, err := readMongoAnswer(connection)
	if err != nil {
		return err
	}
	ok, code, message, err := mongoCommandResult(answer)
	if err != nil {
		return fmt.Errorf("an unreadable answer to listDatabases: %w", err)
	}
	switch {
	case ok:
		return errors.New("the database answers without authentication: its setup is still running")
	case code == mongoUnauthorized:
		return nil
	default:
		return fmt.Errorf("listDatabases failed: %s (%d)", message, code)
	}
}

// mongoListDatabases is an OP_MSG with the command {listDatabases: 1, nameOnly: true, $db: "admin"}.
func mongoListDatabases() []byte {
	var document bytes.Buffer
	document.Write([]byte{0x10})
	document.WriteString("listDatabases\x00")
	_ = binary.Write(&document, binary.LittleEndian, int32(1))
	document.Write([]byte{0x08})
	document.WriteString("nameOnly\x00\x01")
	document.Write([]byte{0x02})
	document.WriteString("$db\x00")
	_ = binary.Write(&document, binary.LittleEndian, int32(len("admin")+1))
	document.WriteString("admin\x00")
	document.WriteByte(0)

	body := binary.LittleEndian.AppendUint32(nil, 0) // flagBits
	body = append(body, 0)                           // a body section
	body = binary.LittleEndian.AppendUint32(body, uint32(4+document.Len()))
	body = append(body, document.Bytes()...)
	message := binary.LittleEndian.AppendUint32(nil, uint32(16+len(body)))
	message = binary.LittleEndian.AppendUint32(message, 1) // requestID
	message = binary.LittleEndian.AppendUint32(message, 0) // responseTo
	message = binary.LittleEndian.AppendUint32(message, mongoOpMsg)
	return append(message, body...)
}

// readMongoAnswer reads one OP_MSG answer and returns its body section's document.
func readMongoAnswer(reader io.Reader) ([]byte, error) {
	header := make([]byte, 16)
	if _, err := io.ReadFull(reader, header); err != nil {
		return nil, fmt.Errorf("no answer to listDatabases: %w", err)
	}
	length := binary.LittleEndian.Uint32(header)
	if opCode := binary.LittleEndian.Uint32(header[12:]); opCode != mongoOpMsg || length < 16+5+5 || length > mongoMaxAnswer {
		return nil, fmt.Errorf("an unexpected answer to listDatabases: opCode %d, %d bytes", opCode, length)
	}
	body := make([]byte, length-16)
	if _, err := io.ReadFull(reader, body); err != nil {
		return nil, fmt.Errorf("an unreadable answer to listDatabases: %w", err)
	}
	if body[4] != 0 {
		return nil, errors.New("an answer to listDatabases without a body section")
	}
	return body[5:], nil
}

// mongoCommandResult reads a command answer's ok, code and errmsg fields, skipping the others.
func mongoCommandResult(document []byte) (ok bool, code int64, message string, err error) {
	if len(document) < 5 || int(binary.LittleEndian.Uint32(document)) != len(document) {
		return false, 0, "", errors.New("a document of the wrong length")
	}
	rest := document[4 : len(document)-1]
	for len(rest) > 0 {
		kind := rest[0]
		end := bytes.IndexByte(rest[1:], 0)
		if end < 0 {
			return false, 0, "", errors.New("an unterminated field name")
		}
		name := string(rest[1 : 1+end])
		value := rest[2+end:]
		size, sizeErr := bsonValueSize(kind, value)
		if sizeErr != nil {
			return false, 0, "", sizeErr
		}
		if size > len(value) {
			return false, 0, "", errors.New("a field longer than its document")
		}
		value = value[:size]
		switch name {
		case "ok":
			ok = bsonNumber(kind, value) == 1
		case "code":
			code = int64(bsonNumber(kind, value))
		case "errmsg":
			if kind == 0x02 && size > 4 {
				message = string(value[4 : size-1])
			}
		}
		rest = rest[2+end+size:]
	}
	return ok, code, message, nil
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
