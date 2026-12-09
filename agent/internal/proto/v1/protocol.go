// Package v1 is version 1 of the Agent protocol: the messages one Fastploy Agent per Server exchanges with the control
// plane through the gateway. Each message is a struct here, a strict Zod schema in src/shared/agent-protocol/v1, and a
// JSON fixture in agent/protocol/v1/testdata that both suites hold their side to.
//
// Every field is always sent. A value that is absent is null, never a missing key, so a decoder that refuses
// unknown fields and a struct without omitempty agree on one encoding. Once the owner's Servers run protocol 1, a change
// to a frozen part bumps the version; provisional kinds may change until their gate, and a new kind with its capability
// is added within protocol 1.
package v1

import (
	"bytes"
	"encoding/json"
	"fmt"
	"reflect"
)

const (
	// Protocol is the version this package speaks.
	Protocol = 1
	// MinProtocol is the oldest version an Agent built from this package still accepts from the control plane.
	MinProtocol = 1
)

// Decode reads exactly one JSON value into v, which must say exactly what v's type says: every field present (a
// field tagged omitempty may be absent), each once and spelled in its case, null only where v has a pointer, a
// json.RawMessage or an interface, and nothing after the value. encoding/json alone accepts a missing field as its
// zero value, a key in another case, a duplicate key, and null for a struct (shape.go).
func Decode(data []byte, v any) error {
	if err := checkShape(data, reflect.TypeOf(v)); err != nil {
		return err
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	return decoder.Decode(v)
}

// Encode writes v as compact JSON without HTML escaping, the one encoding both sides compare fixtures in.
func Encode(v any) ([]byte, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(v); err != nil {
		return nil, fmt.Errorf("encode %T: %w", v, err)
	}
	return bytes.TrimSuffix(out.Bytes(), []byte("\n")), nil
}
