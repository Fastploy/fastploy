// SPDX-License-Identifier: Apache-2.0

package clickhouse

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// fakeServer answers the statements Dump and Restore send, and records what they ran.
type fakeServer struct {
	mu         sync.Mutex
	statements []string
	inserted   map[string]string
	failOnce   map[string]bool
}

func (f *fakeServer) handle(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	statement := r.URL.Query().Get("query")
	if statement == "" {
		statement = string(body)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Header.Get("X-ClickHouse-Key") != "secret" {
		http.Error(w, "Authentication failed", http.StatusForbidden)
		return
	}
	f.statements = append(f.statements, statement)
	for name := range f.failOnce {
		if strings.Contains(statement, name) && strings.HasPrefix(statement, "CREATE") {
			delete(f.failOnce, name)
			http.Error(w, "depends on a table that does not exist yet", http.StatusInternalServerError)
			return
		}
	}
	switch {
	case strings.HasPrefix(statement, "SELECT name FROM system.databases"):
		fmt.Fprint(w, `{"name":"analytics"}`+"\n"+`{"name":"default"}`+"\n")
	case strings.HasPrefix(statement, "SELECT database, name, engine, create_table_query"):
		for _, line := range []string{
			`{"database":"analytics","name":".inner_id.1111","engine":"AggregatingMergeTree","create_table_query":"CREATE TABLE inner","uuid":"2222"}`,
			`{"database":"analytics","name":"daily_mv","engine":"MaterializedView","create_table_query":"CREATE MATERIALIZED VIEW analytics.daily_mv TO analytics.daily","uuid":"3333"}`,
			`{"database":"analytics","name":"events","engine":"MergeTree","create_table_query":"CREATE TABLE analytics.events","uuid":"4444"}`,
			`{"database":"analytics","name":"recent","engine":"View","create_table_query":"CREATE VIEW analytics.recent","uuid":"5555"}`,
			`{"database":"analytics","name":"remote","engine":"Distributed","create_table_query":"CREATE TABLE analytics.remote","uuid":"6666"}`,
			`{"database":"analytics","name":"users_mv","engine":"MaterializedView","create_table_query":"CREATE MATERIALIZED VIEW analytics.users_mv","uuid":"1111"}`,
			`{"database":"default","name":"daily","engine":"SummingMergeTree","create_table_query":"CREATE TABLE default.daily","uuid":"7777"}`,
		} {
			fmt.Fprintln(w, line)
		}
	case strings.HasPrefix(statement, "SELECT name FROM system.columns"):
		fmt.Fprint(w, `{"name":"id"}`+"\n"+`{"name":"value"}`+"\n")
	case strings.HasPrefix(statement, "SELECT `id`, `value` FROM"):
		table := strings.Fields(statement)[4]
		// Larger than one chunk, so a data record spans several.
		fmt.Fprint(w, strings.Repeat("rows of "+table+";", chunkSize/len(table)))
	case strings.HasPrefix(statement, "SELECT database, name, engine FROM system.tables"):
		if r.URL.Query().Get("param_database") == "analytics" {
			fmt.Fprint(w, `{"database":"analytics","name":"stale_mv","engine":"MaterializedView"}`+"\n"+`{"database":"analytics","name":"lookup","engine":"Dictionary"}`+"\n")
		}
	case strings.HasPrefix(statement, "SELECT name FROM system.tables WHERE database = {database:String} AND name IN"):
		fmt.Fprint(w, `{"name":".inner_id.9999"}`+"\n")
	case strings.HasPrefix(statement, "SELECT toUInt64(ifNull(sum(total_bytes), 0)), 0 FROM system.tables"):
		fmt.Fprint(w, "4096\t0\n")
	case strings.HasPrefix(statement, "INSERT INTO"):
		if f.inserted == nil {
			f.inserted = map[string]string{}
		}
		f.inserted[strings.Fields(statement)[2]] = string(body)
	}
}

func startFake(t *testing.T, fake *fakeServer) Client {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(fake.handle))
	t.Cleanup(server.Close)
	return Client{Config: Config{URL: server.URL + "/", User: "backup", Password: "secret"}, HTTP: server.Client()}
}

func TestDumpAndRestoreFollowDependencyOrder(t *testing.T) {
	source := &fakeServer{}
	var dump bytes.Buffer
	if err := Dump(context.Background(), startFake(t, source), &dump); err != nil {
		t.Fatal(err)
	}

	target := &fakeServer{failOnce: map[string]bool{"analytics.recent": true}}
	if err := Restore(context.Background(), startFake(t, target), &dump); err != nil {
		t.Fatal(err)
	}

	var ran []string
	for _, statement := range target.statements {
		// ClickHouse keeps what it drops for minutes otherwise, and the rows need the room.
		if strings.HasPrefix(statement, "DROP") && !strings.HasSuffix(statement, " SYNC") {
			t.Errorf("%s leaves the files", statement)
		}
		if !strings.HasPrefix(statement, "SELECT") {
			ran = append(ran, strings.Join(strings.Fields(statement)[:3], " "))
		}
	}
	want := []string{
		"CREATE DATABASE IF",
		"DROP TABLE IF",      // the stale materialized view first
		"DROP DICTIONARY IF", // a dictionary needs its own statement
		"CREATE DATABASE IF",
		"CREATE TABLE analytics.events",
		"CREATE TABLE analytics.remote",
		"CREATE TABLE default.daily",
		"INSERT INTO `analytics`.`events`",
		"INSERT INTO `default`.`daily`",
		"CREATE VIEW analytics.recent", // fails once and is retried after the materialized views
		"CREATE MATERIALIZED VIEW",
		"CREATE MATERIALIZED VIEW",
		"CREATE VIEW analytics.recent",
		"INSERT INTO `analytics`.`.inner_id.9999`",
	}
	if strings.Join(ran, "\n") != strings.Join(want, "\n") {
		t.Fatalf("restore ran:\n%s\nwant:\n%s", strings.Join(ran, "\n"), strings.Join(want, "\n"))
	}
	for table, rows := range map[string]string{
		"`analytics`.`events`":         "`analytics`.`events`",
		"`default`.`daily`":            "`default`.`daily`",
		"`analytics`.`.inner_id.9999`": "`analytics`.`.inner_id.1111`",
	} {
		if got := target.inserted[table]; got != strings.Repeat("rows of "+rows+";", chunkSize/len(rows)) {
			t.Fatalf("%s received %d bytes, not the dumped rows of %s", table, len(got), rows)
		}
	}
	for _, statement := range source.statements {
		if strings.Contains(statement, "`remote`") || strings.Contains(statement, "`recent`") || strings.Contains(statement, "daily_mv") {
			t.Fatalf("read rows of a table that keeps none: %s", statement)
		}
	}
}

func TestSizePrintsTheServersBytesAndNoLog(t *testing.T) {
	var output bytes.Buffer
	if err := Size(context.Background(), startFake(t, &fakeServer{}), &output); err != nil {
		t.Fatal(err)
	}
	if got := strings.Fields(output.String()); len(got) != 2 || got[0] != "4096" || got[1] != "0" {
		t.Fatalf("size = %q", output.String())
	}
}

func TestRestoreRefusesIncompleteDumps(t *testing.T) {
	client := startFake(t, &fakeServer{})
	var dump bytes.Buffer
	if err := Dump(context.Background(), client, &dump); err != nil {
		t.Fatal(err)
	}
	complete := dump.Bytes()
	for name, input := range map[string][]byte{
		"not a dump":           []byte("PGDMP\n"),
		"no end record":        complete[:bytes.LastIndex(complete, []byte(`{"kind":"end"}`))],
		"cut inside rows":      complete[:bytes.Index(complete, []byte("rows of"))+100],
		"unknown record":       []byte(dumpHeader + `{"kind":"drop everything"}` + "\n"),
		"oversized chunk":      []byte(dumpHeader + `{"kind":"data","database":"a","name":"b","columns":["id"]}` + "\n99999999999\n"),
		"invalid chunk header": []byte(dumpHeader + `{"kind":"data","database":"a","name":"b","columns":["id"]}` + "\nten\n"),
	} {
		if err := Restore(context.Background(), startFake(t, &fakeServer{}), bytes.NewReader(input)); err == nil {
			t.Errorf("%s: restore succeeded", name)
		}
	}
}

func TestDumpReportsServerErrors(t *testing.T) {
	client := startFake(t, &fakeServer{})
	client.Password = "wrong"
	err := Dump(context.Background(), client, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "403") || !strings.Contains(err.Error(), "Authentication failed") {
		t.Fatalf("expected the server's refusal, got %v", err)
	}
}

func TestQuoteEscapesIdentifiers(t *testing.T) {
	if got := qualified("my db", "odd`name\\"); got != "`my db`.`odd\\`name\\\\`" {
		t.Fatalf("unexpected quoting: %s", got)
	}
	for engine, holds := range map[string]bool{"MergeTree": true, "ReplicatedReplacingMergeTree": true, "Log": true, "Memory": true, "Distributed": false, "Buffer": false, "Null": false, "View": false, "Set": false} {
		if holdsRows(engine) != holds {
			t.Errorf("holdsRows(%s) = %t", engine, !holds)
		}
	}
}

func TestAQueryStaysWithTheServerItIsFor(t *testing.T) {
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("the query and its password went to another server")
	}))
	defer other.Close()
	server := httptest.NewServer(http.RedirectHandler(other.URL, http.StatusTemporaryRedirect))
	defer server.Close()
	config := filepath.Join(t.TempDir(), "clickhouse.json")
	if err := os.WriteFile(config, []byte(`{"url":"`+server.URL+`","user":"backup","password":"secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	client, err := LoadClient(config)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Exec(context.Background(), "SELECT 1", nil); err == nil {
		t.Fatal("a redirect must fail the query")
	}
}
