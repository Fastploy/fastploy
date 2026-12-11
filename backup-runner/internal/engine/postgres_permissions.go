// SPDX-License-Identifier: Apache-2.0

package engine

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"strings"

	"github.com/fastploy/fastploy/backup-runner/internal/diskfull"
	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
)

// Permissions are what a pg_dump archive says about the roles of its database: who owns what, what was granted, and
// what is granted on new objects. pg_restore leaves them out, as it would fail on the first role its database does
// not have: a role belongs to the whole server, so no dump brings it along.
type Permissions struct {
	// Command runs SQL from its input on the restored database, each statement on its own.
	Command pipeline.Command
	entries []archiveEntry
	// placeholders are the roles made for this restore alone.
	placeholders []string
}

// Read takes the permissions from the start of an archive, and answers the whole archive. One written by a pg_dump it
// does not know restores without them.
func (p *Permissions) Read(archive io.Reader) (io.Reader, error) {
	entries, whole, err := readArchive(archive)
	if errors.Is(err, errUnknownArchive) {
		fmt.Fprintln(os.Stderr, "the Backup's permissions could not be read, so it restores without them:", err)
		return whole, nil
	}
	p.entries = entries
	return whole, err
}

// MakeRoles makes the roles the archive's row policies and user mappings name and the database lacks, as pg_restore
// cannot leave those out: they may do nothing, and go with DropRoles.
func (p *Permissions) MakeRoles(ctx context.Context) error {
	named := []string{}
	for _, entry := range p.entries {
		for _, role := range namedRoles(entry) {
			if !slices.Contains(named, role) && !strings.ContainsRune(role, 0) {
				named = append(named, role)
			}
		}
	}
	for _, role := range named {
		found, err := p.run(ctx, "SELECT 1 FROM pg_roles WHERE rolname = "+quoteLiteral(role)+";\n")
		if err != nil {
			return err
		}
		if found != "" {
			continue
		}
		p.placeholders = append(p.placeholders, role)
		if _, err := p.run(ctx, "CREATE ROLE "+quoteIdentifier(role)+" NOLOGIN;\n"); err != nil {
			return err
		}
	}
	return nil
}

// DropRoles drops the roles MakeRoles made, with the policies and user mappings that name no other role.
func (p *Permissions) DropRoles(ctx context.Context) error {
	script := strings.Builder{}
	for _, role := range p.placeholders {
		name := quoteIdentifier(role)
		script.WriteString("DROP OWNED BY " + name + ";\nDROP ROLE " + name + ";\n")
	}
	p.placeholders = nil
	if script.Len() == 0 {
		return nil
	}
	_, err := p.run(ctx, script.String())
	return err
}

// Apply gives the restored objects the owners and grants they had in the dump, as far as the database has the roles. A
// statement about a role it lacks fails alone, and what that role owned stays with the role that restores.
func (p *Permissions) Apply(ctx context.Context) error {
	script := permissionsScript(p.entries)
	if script == "" {
		return nil
	}
	_, err := p.run(ctx, script)
	return err
}

// run goes on past a statement that fails: psql's exit code is then still 0. \restrict makes psql refuse its own
// commands from there on, beside isOnlySQL; psql 12 does not know it, and goes on too.
func (p *Permissions) run(ctx context.Context, script string) (string, error) {
	process := exec.CommandContext(ctx, p.Command.Binary, p.Command.Args...)
	process.Env = append(os.Environ(), p.Command.Env...)
	process.Dir = p.Command.Dir
	process.Stdin = strings.NewReader("\\restrict " + rand.Text() + "\n" + script)
	var stdout, stderr bytes.Buffer
	process.Stdout, process.Stderr = &stdout, &stderr
	if err := process.Run(); err != nil {
		failure := fmt.Errorf("%w: restoring the permissions: %v: %s", pipeline.ErrCommandFailed, err, strings.TrimSpace(stderr.String()))
		return "", diskfull.Explain(failure, stderr.String())
	}
	reportRefusals(stderr.String())
	return strings.TrimSpace(stdout.String()), nil
}

// undefinedObject is PostgreSQL's error code for a role it does not have.
const undefinedObject = "ERROR:  42704:"

// reportRefusals logs the statements PostgreSQL refused, but for those about a role it does not have.
func reportRefusals(output string) {
	for line := range strings.Lines(output) {
		if strings.Contains(line, "ERROR:") && !strings.Contains(line, undefinedObject) {
			fmt.Fprintln(os.Stderr, "a permission of the Backup was not restored:", strings.TrimSpace(line))
		}
	}
}

// permissionsScript has the owners first: PostgreSQL rewrites an object's grants when its owner changes. A sequence
// follows the table it belongs to, and refuses another owner before that.
func permissionsScript(entries []archiveEntry) string {
	owners, sequences, grants := strings.Builder{}, strings.Builder{}, strings.Builder{}
	largeObjects := map[string][]string{}
	for _, entry := range entries {
		if entry.kind == "BLOB METADATA" {
			largeObjects[fmt.Sprint(entry.id)] = strings.Fields(entry.definition)
		}
	}
	for _, entry := range entries {
		if entry.kind == "ACL" || entry.kind == "DEFAULT ACL" {
			if statements := grantStatements(entry, largeObjects); isOnlySQL(statements) {
				grants.WriteString(statements + "\n")
			}
			continue
		}
		if entry.owner == "" {
			continue
		}
		target := &owners
		if entry.kind == "SEQUENCE" {
			target = &sequences
		}
		for _, object := range ownedObjects(entry) {
			if statement := "ALTER " + object + " OWNER TO " + quoteIdentifier(entry.owner) + ";"; isOnlySQL(statement) {
				target.WriteString(statement + "\n")
			}
		}
	}
	return owners.String() + sequences.String() + grants.String()
}

// isOnlySQL says whether psql reads text from a dump as SQL and no command of its own, which starts with a backslash and
// may run a program in the runner. pg_dump writes these statements with names alone, quoted where they need it, so
// a string, a comment or a dollar quote, inside which a quote would mean nothing, is not from it. Nor is a colon:
// psql reads :name as its variable, and reads that variable's text as typed, such as the last error, which may quote a
// name from the dump. psql ends a line at a zero byte, which no PostgreSQL text has, and so would read on unquoted.
func isOnlySQL(text string) bool {
	if strings.ContainsRune(text, 0) {
		return false
	}
	parts := strings.Split(text, `"`)
	for index := 0; index < len(parts); index += 2 {
		if strings.ContainsAny(parts[index], `\'$:`) || strings.Contains(parts[index], "--") || strings.Contains(parts[index], "/*") {
			return false
		}
	}
	return len(parts)%2 == 1
}

// grantStatements are an entry's own, or, as PostgreSQL 17 writes large objects with the same grants once, those of the
// first repeated for each.
func grantStatements(entry archiveEntry, largeObjects map[string][]string) string {
	if !strings.HasPrefix(entry.tag, "LARGE OBJECTS ") {
		return entry.definition
	}
	script := strings.Builder{}
	for _, id := range entry.depends {
		objects := largeObjects[id]
		for _, object := range objects {
			script.WriteString(strings.ReplaceAll(entry.definition,
				" ON LARGE OBJECT "+objects[0]+" ", " ON LARGE OBJECT "+object+" ") + "\n")
		}
	}
	return script.String()
}

// ownedObjects name an entry's objects as ALTER … OWNER TO takes them, as pg_restore does (_getObjectDescription); none
// for a kind without an owner of its own, such as an index.
func ownedObjects(entry archiveEntry) []string {
	switch entry.kind {
	case "COLLATION", "CONVERSION", "DOMAIN", "FOREIGN TABLE", "MATERIALIZED VIEW", "SEQUENCE", "STATISTICS", "TABLE",
		"TEXT SEARCH CONFIGURATION", "TEXT SEARCH DICTIONARY", "TYPE", "VIEW":
		return []string{entry.kind + " " + quoteIdentifier(entry.schema) + "." + quoteIdentifier(entry.tag)}
	case "EVENT TRIGGER", "FOREIGN DATA WRAPPER", "PROCEDURAL LANGUAGE", "PUBLICATION", "SCHEMA", "SERVER", "SUBSCRIPTION":
		return []string{entry.kind + " " + quoteIdentifier(entry.tag)}
	case "AGGREGATE", "FUNCTION", "OPERATOR", "OPERATOR CLASS", "OPERATOR FAMILY", "PROCEDURE":
		// Only its DROP statement has an overloaded object's arguments.
		object, dropped := strings.CutPrefix(entry.drop, "DROP ")
		if !dropped {
			return nil
		}
		return []string{strings.TrimSuffix(strings.TrimSpace(object), ";")}
	case "BLOB":
		return []string{"LARGE OBJECT " + entry.tag}
	case "BLOB METADATA":
		objects := strings.Fields(entry.definition)
		for index, object := range objects {
			objects[index] = "LARGE OBJECT " + object
		}
		return objects
	default:
		return nil
	}
}

// namedRoles are the roles a row policy is for, or a user mapping maps.
func namedRoles(entry archiveEntry) []string {
	before := map[string]string{"POLICY": "TO", "USER MAPPING": "FOR"}[entry.kind]
	if before == "" {
		return nil
	}
	words := sqlWords(entry.definition)
	start := slices.Index(words, before)
	if entry.kind == "POLICY" && start >= 0 {
		if condition := slices.IndexFunc(words, func(word string) bool { return word == "USING" || word == "WITH" }); condition >= 0 && condition < start {
			return nil
		}
	}
	if start < 0 {
		return nil
	}
	roles := []string{}
	for index := start + 1; index < len(words); index += 2 {
		if role := unquoteIdentifier(words[index]); role != "public" {
			roles = append(roles, role)
		}
		if index+1 >= len(words) || words[index+1] != "," {
			break
		}
	}
	return roles
}

// sqlWords splits a statement's start into its words, its quoted identifiers whole. A condition's own words may be cut
// anywhere: nothing after it is read.
func sqlWords(statement string) []string {
	words := []string{}
	word := strings.Builder{}
	end := func() {
		if word.Len() > 0 {
			words = append(words, word.String())
			word.Reset()
		}
	}
	quoted := false
	for _, letter := range statement {
		switch {
		case letter == '"':
			quoted = !quoted
			word.WriteRune(letter)
		case quoted:
			word.WriteRune(letter)
		case strings.ContainsRune(" \t\r\n", letter):
			end()
		case strings.ContainsRune(",();", letter):
			end()
			words = append(words, string(letter))
		default:
			word.WriteRune(letter)
		}
	}
	end()
	return words
}

func quoteIdentifier(name string) string { return `"` + strings.ReplaceAll(name, `"`, `""`) + `"` }

func unquoteIdentifier(name string) string {
	if inner, quoted := strings.CutPrefix(name, `"`); quoted {
		return strings.ReplaceAll(strings.TrimSuffix(inner, `"`), `""`, `"`)
	}
	return name
}

// quoteLiteral writes an escape string, which psql and PostgreSQL read alike whatever standard_conforming_strings is: the
// database's own role may turn it off, and psql would then read a plain string's backslash as escaping its end.
func quoteLiteral(value string) string {
	return "E'" + strings.NewReplacer(`\`, `\\`, "'", "''").Replace(value) + "'"
}
