// SPDX-License-Identifier: Apache-2.0

package clickhouse

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// A dump is this header, then one JSON record per line. A data record is followed by chunks of Native data,
// each its length on a line and then its bytes, and a chunk of length 0. The records come in the order a
// restore must follow: the databases; the tables, then their data; views and dictionaries; materialized views,
// then the data of those that keep their own. A dump without its end record is incomplete.
const dumpHeader = "FASTPLOY-CLICKHOUSE-DUMP 1\n"

const (
	recordDatabase = "database"
	recordCreate   = "create"
	recordData     = "data"
	recordEnd      = "end"
)

type record struct {
	Kind     string `json:"kind"`
	Database string `json:"database,omitempty"`
	Name     string `json:"name,omitempty"`
	Create   string `json:"create,omitempty"`
	// Columns are the ones a data record holds, in its order: every column but ALIAS and EPHEMERAL ones.
	Columns []string `json:"columns,omitempty"`
	// Inner data belongs to the table a materialized view without TO keeps its rows in.
	Inner bool `json:"inner,omitempty"`
}

type table struct {
	Database string `json:"database"`
	Name     string `json:"name"`
	Engine   string `json:"engine"`
	Create   string `json:"create_table_query"`
	UUID     string `json:"uuid"`
}

// Databases whose tables live on this server; the ones that point at another server, and the system ones, are
// left out.
const userDatabases = "SELECT name FROM system.databases WHERE engine IN ('Atomic', 'Ordinary') AND name NOT IN ('system', 'INFORMATION_SCHEMA', 'information_schema')"

// Engines whose rows live in the table and can be read back. The rest keep no rows (View, Null), read another
// source (Distributed, Merge, Buffer, URL, S3, Kafka, MySQL…) or cannot be read (Set).
func holdsRows(engine string) bool {
	switch engine {
	case "Log", "TinyLog", "StripeLog", "Memory", "EmbeddedRocksDB":
		return true
	}
	return strings.HasSuffix(engine, "MergeTree")
}

const chunkSize = 1 << 20

func Dump(ctx context.Context, client Client, output io.Writer) error {
	databases, err := rows[struct {
		Name string `json:"name"`
	}](ctx, client, userDatabases+" ORDER BY name", nil)
	if err != nil {
		return fmt.Errorf("list databases: %w", err)
	}
	tables, err := rows[table](ctx, client, "SELECT database, name, engine, create_table_query, toString(uuid) AS uuid FROM system.tables WHERE database IN ("+userDatabases+") AND NOT is_temporary ORDER BY database, name", nil)
	if err != nil {
		return fmt.Errorf("list tables: %w", err)
	}
	writer := bufio.NewWriterSize(output, chunkSize)
	dump := dumper{client: client, writer: writer}
	if _, err := writer.WriteString(dumpHeader); err != nil {
		return err
	}
	for _, database := range databases {
		if err := dump.record(record{Kind: recordDatabase, Database: database.Name}); err != nil {
			return err
		}
	}
	plain, views, materialized, inner := classify(tables)
	for _, phase := range [][]table{plain, views, materialized} {
		for _, item := range phase {
			if err := dump.record(record{Kind: recordCreate, Database: item.Database, Name: item.Name, Create: item.Create}); err != nil {
				return err
			}
		}
		for _, item := range phase {
			if holdsRows(item.Engine) {
				err = dump.data(ctx, item.Database, item.Name, item.Name, false)
			} else if own, ok := item.innerTable(inner); ok && item.Engine == "MaterializedView" {
				err = dump.data(ctx, item.Database, item.Name, own, true)
			}
			if err != nil {
				return err
			}
		}
	}
	if err := dump.record(record{Kind: recordEnd}); err != nil {
		return err
	}
	return writer.Flush()
}

// classify orders a server's tables for a restore, and finds the table each materialized view keeps its rows
// in: `.inner_id.<its UUID>`, or `.inner.<its name>` in an Ordinary database.
func classify(tables []table) (plain, views, materialized []table, inner map[string]string) {
	inner = map[string]string{}
	for _, item := range tables {
		switch {
		case strings.HasPrefix(item.Name, ".inner_id."):
			inner[item.Database+"\x00"+strings.TrimPrefix(item.Name, ".inner_id.")] = item.Name
		case strings.HasPrefix(item.Name, ".inner."):
			inner[item.Database+"\x00"+strings.TrimPrefix(item.Name, ".inner.")] = item.Name
		case item.Engine == "MaterializedView":
			materialized = append(materialized, item)
		case item.Engine == "View" || item.Engine == "Dictionary":
			views = append(views, item)
		default:
			plain = append(plain, item)
		}
	}
	return plain, views, materialized, inner
}

func (view table) innerTable(inner map[string]string) (string, bool) {
	if name, ok := inner[view.Database+"\x00"+view.UUID]; ok {
		return name, true
	}
	name, ok := inner[view.Database+"\x00"+view.Name]
	return name, ok
}

type dumper struct {
	client Client
	writer *bufio.Writer
}

func (d dumper) record(item record) error {
	line, err := json.Marshal(item)
	if err != nil {
		return err
	}
	if _, err := d.writer.Write(append(line, '\n')); err != nil {
		return err
	}
	return nil
}

// data writes the rows of source, which is name itself or the inner table of the materialized view name.
func (d dumper) data(ctx context.Context, database, name, source string, inner bool) error {
	columns, err := rows[struct {
		Name string `json:"name"`
	}](ctx, d.client, "SELECT name FROM system.columns WHERE database = {database:String} AND table = {table:String} AND default_kind NOT IN ('ALIAS', 'EPHEMERAL') ORDER BY position", map[string]string{"database": database, "table": source})
	if err != nil {
		return fmt.Errorf("list the columns of %s.%s: %w", database, source, err)
	}
	names := make([]string, len(columns))
	quoted := make([]string, len(columns))
	for index, column := range columns {
		names[index] = column.Name
		quoted[index] = quote(column.Name)
	}
	if err := d.record(record{Kind: recordData, Database: database, Name: name, Columns: names, Inner: inner}); err != nil {
		return err
	}
	body, err := d.client.Query(ctx, "SELECT "+strings.Join(quoted, ", ")+" FROM "+qualified(database, source)+" FORMAT Native", nil, nil, nil)
	if err != nil {
		return fmt.Errorf("read %s.%s: %w", database, source, err)
	}
	defer body.Close()
	buffer := make([]byte, chunkSize)
	for {
		count, readErr := body.Read(buffer)
		if count > 0 {
			if _, err := fmt.Fprintf(d.writer, "%d\n", count); err != nil {
				return err
			}
			if _, err := d.writer.Write(buffer[:count]); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			break
		}
		// ClickHouse cuts the response short when a query fails after it started answering.
		if readErr != nil {
			return fmt.Errorf("read %s.%s: %w", database, source, readErr)
		}
	}
	_, err = d.writer.WriteString("0\n")
	return err
}
