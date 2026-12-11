// SPDX-License-Identifier: Apache-2.0

package clickhouse

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strconv"
	"strings"
)

// Restore replaces every database a dump holds with the dump's contents; other databases stay as they are.
func Restore(ctx context.Context, client Client, input io.Reader) error {
	reader := bufio.NewReaderSize(input, chunkSize)
	header, err := reader.ReadString('\n')
	if err != nil || header != dumpHeader {
		return errors.New("input is not a Fastploy ClickHouse dump")
	}
	var pending []record
	for {
		line, err := reader.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			return errors.New("the dump ends before its end record")
		}
		if err != nil {
			return err
		}
		var item record
		if err := json.Unmarshal(line, &item); err != nil {
			return fmt.Errorf("read dump record: %w", err)
		}
		switch item.Kind {
		case recordDatabase:
			err = empty(ctx, client, item.Database)
		case recordCreate:
			pending = append(pending, item)
		case recordData:
			if err = createAll(ctx, client, pending); err == nil {
				pending = nil
				err = load(ctx, client, item, &chunks{reader: reader})
			}
		case recordEnd:
			return createAll(ctx, client, pending)
		default:
			err = fmt.Errorf("unknown dump record %q", item.Kind)
		}
		if err != nil {
			return err
		}
	}
}

// Dropping out of dependency order needs ClickHouse's dependency checks off.
var withoutDependencyChecks = url.Values{
	"check_table_dependencies":             {"0"},
	"check_referential_table_dependencies": {"0"},
}

// empty creates a database, or drops everything in it: materialized views first, so no dropped table feeds one. SYNC
// gives their room back at once; without it ClickHouse keeps a dropped table's files for eight minutes.
func empty(ctx context.Context, client Client, database string) error {
	if err := client.Exec(ctx, "CREATE DATABASE IF NOT EXISTS "+quote(database), nil); err != nil {
		return fmt.Errorf("create database %s: %w", database, err)
	}
	existing, err := rows[table](ctx, client, "SELECT database, name, engine FROM system.tables WHERE database = {database:String} AND NOT is_temporary AND NOT startsWith(name, '.inner') ORDER BY engine != 'MaterializedView', name", map[string]string{"database": database})
	if err != nil {
		return fmt.Errorf("list the tables of %s: %w", database, err)
	}
	for _, item := range existing {
		kind := "TABLE"
		if item.Engine == "Dictionary" {
			kind = "DICTIONARY"
		}
		if err := client.Exec(ctx, "DROP "+kind+" IF EXISTS "+qualified(database, item.Name)+" SYNC", withoutDependencyChecks); err != nil {
			return fmt.Errorf("drop %s.%s: %w", database, item.Name, err)
		}
	}
	return nil
}

// createAll runs definitions in rounds until all succeed, so one that depends on another created later in the
// same group still works. A round in which none succeeds ends it with the first failure.
func createAll(ctx context.Context, client Client, pending []record) error {
	for len(pending) > 0 {
		var failed []record
		var firstErr error
		for _, item := range pending {
			if err := client.Exec(ctx, item.Create, nil); err != nil {
				failed = append(failed, item)
				if firstErr == nil {
					firstErr = fmt.Errorf("create %s.%s: %w", item.Database, item.Name, err)
				}
			}
		}
		if len(failed) == len(pending) {
			return firstErr
		}
		pending = failed
	}
	return nil
}

// load streams a data record's rows into its table, or into the table its materialized view keeps them in.
// Inserting there directly, not through the view, keeps materialized views reading from this one from
// processing restored rows a second time.
func load(ctx context.Context, client Client, item record, data *chunks) error {
	target := item.Name
	if item.Inner {
		own, err := rows[struct {
			Name string `json:"name"`
		}](ctx, client, "SELECT name FROM system.tables WHERE database = {database:String} AND name IN (concat('.inner.', {view:String}), concat('.inner_id.', toString((SELECT uuid FROM system.tables WHERE database = {database:String} AND name = {view:String}))))", map[string]string{"database": item.Database, "view": item.Name})
		if err != nil || len(own) != 1 {
			return errors.Join(fmt.Errorf("find the table of materialized view %s.%s", item.Database, item.Name), err)
		}
		target = own[0].Name
	}
	quoted := make([]string, len(item.Columns))
	for index, column := range item.Columns {
		quoted[index] = quote(column)
	}
	statement := "INSERT INTO " + qualified(item.Database, target) + " (" + strings.Join(quoted, ", ") + ") FORMAT Native"
	settings := url.Values{"insert_allow_materialized_columns": {"1"}, "async_insert": {"0"}}
	body, err := client.Query(ctx, statement, nil, settings, data)
	if err == nil {
		_, err = io.Copy(io.Discard, body)
		err = errors.Join(err, body.Close())
	}
	if err != nil {
		return fmt.Errorf("load %s.%s: %w", item.Database, item.Name, err)
	}
	if !data.done {
		return fmt.Errorf("load %s.%s: ClickHouse stopped reading its rows", item.Database, item.Name)
	}
	return nil
}

// chunks reads one data record's Native bytes out of the dump, up to its closing empty chunk.
type chunks struct {
	reader    *bufio.Reader
	remaining int64
	done      bool
}

func (c *chunks) Read(buffer []byte) (int, error) {
	for c.remaining == 0 {
		if c.done {
			return 0, io.EOF
		}
		line, err := c.reader.ReadString('\n')
		if err != nil {
			return 0, errors.Join(errors.New("the dump ends inside a table's rows"), err)
		}
		size, err := strconv.ParseInt(strings.TrimSuffix(line, "\n"), 10, 64)
		if err != nil || size < 0 || size > chunkSize {
			return 0, errors.New("the dump has an invalid chunk")
		}
		c.remaining = size
		c.done = size == 0
	}
	if int64(len(buffer)) > c.remaining {
		buffer = buffer[:c.remaining]
	}
	count, err := c.reader.Read(buffer)
	c.remaining -= int64(count)
	if errors.Is(err, io.EOF) && c.remaining > 0 {
		return count, errors.New("the dump ends inside a table's rows")
	}
	return count, err
}

// Report prints what a server holds outside its system databases: databases with tables, tables (not counting
// those materialized views keep their rows in), and bytes, separated by tabs.
func Report(ctx context.Context, client Client, output io.Writer) error {
	return printRow(ctx, client, output, "count(DISTINCT database), countIf(NOT startsWith(name, '.inner')), toUInt64(ifNull(sum(total_bytes), 0))")
}

// Size prints the bytes a server holds outside its system databases, and 0 for the log it does not write.
func Size(ctx context.Context, client Client, output io.Writer) error {
	return printRow(ctx, client, output, "toUInt64(ifNull(sum(total_bytes), 0)), 0")
}

func printRow(ctx context.Context, client Client, output io.Writer, columns string) error {
	body, err := client.Query(ctx, "SELECT "+columns+" FROM system.tables WHERE database IN ("+userDatabases+") AND NOT is_temporary FORMAT TabSeparated", nil, nil, nil)
	if err != nil {
		return err
	}
	defer body.Close()
	_, err = io.Copy(output, body)
	return err
}
