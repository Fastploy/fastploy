// SPDX-License-Identifier: Apache-2.0

// Package clickhouse dumps a ClickHouse server's databases through its HTTP interface and restores them: the
// definitions of their tables, views and dictionaries, and the data of the tables in ClickHouse's Native format.
package clickhouse

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
)

// Config is how the runner hands a server's address and credentials to this package, in a file only it reads.
type Config struct {
	URL      string `json:"url"`
	User     string `json:"user"`
	Password string `json:"password"`
}

type Client struct {
	Config
	HTTP *http.Client
}

func LoadClient(path string) (Client, error) {
	contents, err := os.ReadFile(path)
	if err != nil {
		return Client{}, fmt.Errorf("read ClickHouse connection: %w", err)
	}
	var config Config
	if err := json.Unmarshal(contents, &config); err != nil || config.URL == "" {
		return Client{}, errors.New("ClickHouse connection is invalid")
	}
	// ClickHouse never redirects a query, and one that followed a redirect would take the password with it.
	stay := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return Client{Config: config, HTTP: &http.Client{CheckRedirect: stay}}, nil
}

// Query runs a statement and returns its output. With data, the statement travels in the URL and data is its
// input, as for INSERT ... FORMAT Native. params fills {name:Type} placeholders; settings are query settings.
func (c Client) Query(ctx context.Context, statement string, params map[string]string, settings url.Values, data io.Reader) (io.ReadCloser, error) {
	values := url.Values{}
	for name, value := range settings {
		values[name] = value
	}
	for name, value := range params {
		values.Set("param_"+name, value)
	}
	body := io.Reader(strings.NewReader(statement))
	if data != nil {
		values.Set("query", statement)
		body = data
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.URL+"?"+values.Encode(), body)
	if err != nil {
		return nil, err
	}
	request.Header.Set("X-ClickHouse-User", c.User)
	request.Header.Set("X-ClickHouse-Key", c.Password)
	response, err := c.HTTP.Do(request)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		defer response.Body.Close()
		message, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		return nil, fmt.Errorf("ClickHouse answered %d: %s", response.StatusCode, strings.TrimSpace(string(message)))
	}
	return response.Body, nil
}

// Exec runs a statement whose output does not matter, reading it to the end so a late error surfaces.
func (c Client) Exec(ctx context.Context, statement string, settings url.Values) error {
	body, err := c.Query(ctx, statement, nil, settings, nil)
	if err != nil {
		return err
	}
	_, err = io.Copy(io.Discard, body)
	return errors.Join(err, body.Close())
}

// rows reads a query's result, one JSON object per row.
func rows[T any](ctx context.Context, c Client, statement string, params map[string]string) ([]T, error) {
	body, err := c.Query(ctx, statement+" FORMAT JSONEachRow", params, displaySecrets, nil)
	if err != nil {
		return nil, err
	}
	defer body.Close()
	decoder := json.NewDecoder(body)
	var result []T
	for {
		var row T
		if err := decoder.Decode(&row); errors.Is(err, io.EOF) {
			return result, nil
		} else if err != nil {
			return nil, fmt.Errorf("read ClickHouse result: %w", err)
		}
		result = append(result, row)
	}
}

// displaySecrets shows the passwords in the definitions of dictionaries and of tables that read other servers,
// so a restore recreates them working. It takes effect only where the server allows it; elsewhere ClickHouse
// writes '[HIDDEN]' instead.
var displaySecrets = url.Values{"format_display_secrets_in_show_and_select": {"1"}}

func quote(name string) string {
	return "`" + strings.NewReplacer(`\`, `\\`, "`", "\\`").Replace(name) + "`"
}

func qualified(database, name string) string { return quote(database) + "." + quote(name) }
