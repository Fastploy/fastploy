package v1

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"reflect"
	"strings"
	"time"
)

var (
	rawMessageType = reflect.TypeFor[json.RawMessage]()
	timeType       = reflect.TypeFor[time.Time]()
)

// checkShape walks data's tokens beside t and refuses what Decode's doc names. It checks only the shape; values
// are then decoded by encoding/json.
func checkShape(data []byte, t reflect.Type) error {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	// v is the pointer Decode writes through; the value it points to is what must not be null.
	if t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if err := shape(decoder, t, "$"); err != nil {
		return err
	}
	if _, err := decoder.Token(); err != io.EOF {
		return errors.New("more after the JSON value")
	}
	return nil
}

func shape(d *json.Decoder, t reflect.Type, at string) error {
	token, err := d.Token()
	if err != nil {
		return fmt.Errorf("%s: %w", at, err)
	}
	return shapeFrom(d, token, t, at)
}

func shapeFrom(d *json.Decoder, token json.Token, t reflect.Type, at string) error {
	if t == rawMessageType || t.Kind() == reflect.Interface {
		return skipFrom(d, token)
	}
	if t.Kind() == reflect.Pointer {
		if token == nil {
			return nil
		}
		return shapeFrom(d, token, t.Elem(), at)
	}
	if token == nil {
		return fmt.Errorf("%s: null where %s is needed", at, t)
	}
	switch {
	case t == timeType:
		return expect[string](token, at, "a time")
	case t.Kind() == reflect.Struct:
		if err := expectDelim(token, '{', at); err != nil {
			return err
		}
		return object(d, t, at)
	case t.Kind() == reflect.Slice:
		if err := expectDelim(token, '[', at); err != nil {
			return err
		}
		return list(d, t.Elem(), at)
	case t.Kind() == reflect.Map:
		if err := expectDelim(token, '{', at); err != nil {
			return err
		}
		return mapping(d, t.Elem(), at)
	case t.Kind() == reflect.String:
		return expect[string](token, at, "a string")
	case t.Kind() == reflect.Bool:
		return expect[bool](token, at, "a boolean")
	default:
		return expect[json.Number](token, at, "a number")
	}
}

func expect[T any](token json.Token, at, what string) error {
	if _, ok := token.(T); !ok {
		return fmt.Errorf("%s: %v where %s is needed", at, token, what)
	}
	return nil
}

func expectDelim(token json.Token, want json.Delim, at string) error {
	if delim, ok := token.(json.Delim); !ok || delim != want {
		return fmt.Errorf("%s: %v where %q is needed", at, token, want)
	}
	return nil
}

type fieldShape struct {
	t        reflect.Type
	optional bool
}

// fieldsOf maps each JSON name of t's exported fields to its type; an omitempty field is optional.
func fieldsOf(t reflect.Type) map[string]fieldShape {
	fields := map[string]fieldShape{}
	for i := range t.NumField() {
		field := t.Field(i)
		if !field.IsExported() {
			continue
		}
		name, options, _ := strings.Cut(field.Tag.Get("json"), ",")
		if name == "-" {
			continue
		}
		if name == "" {
			name = field.Name
		}
		fields[name] = fieldShape{t: field.Type, optional: strings.Contains(options, "omitempty")}
	}
	return fields
}

func object(d *json.Decoder, t reflect.Type, at string) error {
	fields := fieldsOf(t)
	seen := map[string]bool{}
	for d.More() {
		key, err := objectKey(d, seen, at)
		if err != nil {
			return err
		}
		field, ok := fields[key]
		if !ok {
			return fmt.Errorf("%s: unknown field %q", at, key)
		}
		if err := shape(d, field.t, at+"."+key); err != nil {
			return err
		}
	}
	for name, field := range fields {
		if !seen[name] && !field.optional {
			return fmt.Errorf("%s: missing field %q", at, name)
		}
	}
	_, err := d.Token()
	return err
}

func objectKey(d *json.Decoder, seen map[string]bool, at string) (string, error) {
	token, err := d.Token()
	if err != nil {
		return "", fmt.Errorf("%s: %w", at, err)
	}
	key, _ := token.(string)
	if seen[key] {
		return "", fmt.Errorf("%s: duplicate key %q", at, key)
	}
	seen[key] = true
	return key, nil
}

func list(d *json.Decoder, element reflect.Type, at string) error {
	for d.More() {
		if err := shape(d, element, at+"[]"); err != nil {
			return err
		}
	}
	_, err := d.Token()
	return err
}

func mapping(d *json.Decoder, value reflect.Type, at string) error {
	seen := map[string]bool{}
	for d.More() {
		key, err := objectKey(d, seen, at)
		if err != nil {
			return err
		}
		if err := shape(d, value, at+"."+key); err != nil {
			return err
		}
	}
	_, err := d.Token()
	return err
}

// skipFrom passes over the value token starts, checking only that it is well formed and has no duplicate keys.
func skipFrom(d *json.Decoder, token json.Token) error {
	delim, ok := token.(json.Delim)
	if !ok {
		return nil
	}
	seen := map[string]bool{}
	for d.More() {
		if delim == '{' {
			if _, err := objectKey(d, seen, "$"); err != nil {
				return err
			}
		}
		next, err := d.Token()
		if err != nil {
			return err
		}
		if err := skipFrom(d, next); err != nil {
			return err
		}
	}
	_, err := d.Token()
	return err
}
