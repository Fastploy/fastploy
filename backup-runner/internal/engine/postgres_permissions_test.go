// SPDX-License-Identifier: Apache-2.0

package engine

import (
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/fastploy/fastploy/backup-runner/internal/pipeline"
)

// The archives come from pg_dump 14, 16 and 17, which write its three versions that PostgreSQL 12 to 19 have. The
// whole restore, against a real PostgreSQL 18: database-restore-room.integration.spec.ts.
func TestPermissionsOfEveryArchiveVersion(t *testing.T) {
	for _, major := range []string{"14", "16", "17"} {
		t.Run(major, func(t *testing.T) {
			archive := readFixture(t, major)
			permissions := &Permissions{}
			whole, err := permissions.Read(iotest.OneByteReader(bytes.NewReader(archive)))
			if err != nil {
				t.Fatal(err)
			}
			if again, err := io.ReadAll(whole); err != nil || !bytes.Equal(again, archive) {
				t.Fatalf("pg_restore would read %d bytes (%v), want the archive's %d", len(again), err, len(archive))
			}
			// pg_dump 14 writes two spaces before TO.
			script := strings.ReplaceAll(permissionsScript(permissions.entries), "  ", " ")
			for _, statement := range []string{
				`ALTER TABLE "public"."orders" OWNER TO "writer";`,
				`ALTER FUNCTION public.total(since integer) OWNER TO "writer";`,
				`ALTER LARGE OBJECT 4711 OWNER TO "writer";`,
				`ALTER LARGE OBJECT 4712 OWNER TO "writer";`,
				`REVOKE ALL ON FUNCTION public.total(since integer) FROM PUBLIC;`,
				`GRANT SELECT ON TABLE public.orders TO reader;`,
				`GRANT SELECT ON TABLE public.orders TO "odd ""role";`,
				`GRANT SELECT ON LARGE OBJECT 4711 TO reader;`,
				`GRANT SELECT ON LARGE OBJECT 4712 TO reader;`,
				`ALTER DEFAULT PRIVILEGES FOR ROLE writer GRANT SELECT ON TABLES TO reader;`,
			} {
				if !strings.Contains(script, statement) {
					t.Errorf("missing %s in:\n%s", statement, script)
				}
			}
			named := []string{}
			for _, entry := range permissions.entries {
				named = append(named, namedRoles(entry)...)
			}
			if want := []string{"reader", `odd "role`}; !slices.Equal(named, want) {
				t.Errorf("the policies are for %q, want %q", named, want)
			}
		})
	}
}

func TestAnArchiveOfAnUnknownVersionRestoresWithoutPermissions(t *testing.T) {
	newer := bytes.Clone(readFixture(t, "17"))
	newer[6] = 99
	for name, archive := range map[string][]byte{"newer": newer, "no archive": []byte("plain"), "empty": {}} {
		permissions := &Permissions{}
		whole, err := permissions.Read(bytes.NewReader(archive))
		if err != nil || permissions.entries != nil {
			t.Fatalf("%s: %v, %d entries", name, err, len(permissions.entries))
		}
		if again, err := io.ReadAll(whole); err != nil || !bytes.Equal(again, archive) {
			t.Fatalf("%s: pg_restore would read %d bytes (%v), want %d", name, len(again), err, len(archive))
		}
	}
}

// The Backup is read before the database is emptied, so one damaged at its start fails before anything changed.
func TestAnArchiveThatCannotBeReadFails(t *testing.T) {
	damaged := errors.New("authentication failed")
	source := io.MultiReader(bytes.NewReader(readFixture(t, "17")[:500]), iotest.ErrReader(damaged))
	if _, err := (&Permissions{}).Read(source); !errors.Is(err, damaged) {
		t.Fatalf("got %v, want %v", err, damaged)
	}
}

func TestPsqlReadsTheDumpsTextAsOnlySQL(t *testing.T) {
	const grant = `GRANT SELECT ON TABLE public."a\! -- 'b' ""c" TO reader;`
	entries := []archiveEntry{
		{kind: "ACL", definition: grant},
		{kind: "ACL", definition: "GRANT SELECT ON TABLE public.t TO reader;\n\\! touch /tmp/ran"},
		{kind: "ACL", definition: `GRANT SELECT ON TABLE public.t TO "reader;`},
		{kind: "ACL", definition: "/* \" */ \\! touch /tmp/ran /* \" */"},
		{kind: "DEFAULT ACL", definition: "$$\"$$ \\! touch /tmp/ran"},
		{kind: "FUNCTION", owner: "reader", drop: "DROP FUNCTION public.f() \\! touch /tmp/ran;"},
		{kind: "TABLE", schema: "public", tag: "t\n\\! touch", owner: `o"r`},
		// psql reads :name as its variable, whose text, such as the last error, it reads again as typed.
		{kind: "ACL", definition: "GRANT SELECT ON TABLE public.t TO :LAST_ERROR_MESSAGE;"},
		{kind: "ACL", definition: "GRANT SELECT ON TABLE public.t TO :'LAST_ERROR_MESSAGE';"},
		// psql ends a line at a zero byte and would read the rest of the script with its quotes the other way round.
		{kind: "ACL", definition: "GRANT SELECT ON TABLE public.\"t\x00\" TO reader;"},
		{kind: "TABLE", schema: "public", tag: "t", owner: "o\x00"},
		{kind: "TABLE", schema: "public\x00", tag: "t", owner: "o"},
		{kind: "BLOB", tag: "1 OWNER TO x; \\! touch /tmp/ran", owner: "o"},
		{kind: "FUNCTION", owner: "reader", drop: "DROP FUNCTION public.f(a integer DEFAULT 1::integer);"},
	}
	want := "ALTER TABLE \"public\".\"t\n\\! touch\" OWNER TO \"o\"\"r\";\n" + grant + "\n"
	if script := permissionsScript(entries); script != want {
		t.Fatalf("got %s, want %s", script, want)
	}
}

// A role's name is any text in a crafted dump, and the database's own role may turn standard_conforming_strings off, with
// which psql would read a plain string's backslash as escaping its end.
func TestTheRolesMadeForPoliciesAreNamedOnlyInSQL(t *testing.T) {
	read := filepath.Join(t.TempDir(), "read.sql")
	psql := filepath.Join(t.TempDir(), "psql")
	if err := os.WriteFile(psql, []byte("#!/bin/sh\ncat >>\""+read+"\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	permissions := &Permissions{Command: pipeline.Command{Binary: psql}, entries: []archiveEntry{{
		kind: "POLICY", definition: `CREATE POLICY p ON public.t TO "x\'; \! touch /tmp/ran #", "a""\! b", "nul` + "\x00" + `";`,
	}}}
	if err := permissions.MakeRoles(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := permissions.DropRoles(t.Context()); err != nil {
		t.Fatal(err)
	}
	script, err := os.ReadFile(read)
	if err != nil {
		t.Fatal(err)
	}
	statements := []string{}
	for line := range strings.Lines(string(script)) {
		if !strings.HasPrefix(line, "\\restrict ") {
			statements = append(statements, strings.TrimSuffix(line, "\n"))
		}
	}
	want := []string{
		`SELECT 1 FROM pg_roles WHERE rolname = E'x\\''; \\! touch /tmp/ran #';`,
		`CREATE ROLE "x\'; \! touch /tmp/ran #" NOLOGIN;`,
		`SELECT 1 FROM pg_roles WHERE rolname = E'a"\\! b';`,
		`CREATE ROLE "a""\! b" NOLOGIN;`,
		`DROP OWNED BY "x\'; \! touch /tmp/ran #";`, `DROP ROLE "x\'; \! touch /tmp/ran #";`,
		`DROP OWNED BY "a""\! b";`, `DROP ROLE "a""\! b";`,
	}
	if !slices.Equal(statements, want) {
		t.Fatalf("psql read:\n%s\nwant:\n%s", strings.Join(statements, "\n"), strings.Join(want, "\n"))
	}
}

func TestPsqlIsToldToRefuseItsOwnCommands(t *testing.T) {
	permissions := &Permissions{Command: pipeline.Command{Binary: "/bin/cat"}}
	keys := []string{}
	for range 2 {
		script, err := permissions.run(t.Context(), "SELECT 1;")
		first, rest, _ := strings.Cut(script, "\n")
		key, restricted := strings.CutPrefix(first, "\\restrict ")
		if err != nil || !restricted || len(key) < 20 || rest != "SELECT 1;" {
			t.Fatalf("psql reads %q (%v)", script, err)
		}
		keys = append(keys, key)
	}
	if keys[0] == keys[1] {
		t.Fatal("every run has the same key, which a dump could name")
	}
}

func TestRolesOfPoliciesAndUserMappings(t *testing.T) {
	for _, test := range []struct {
		kind, definition string
		want             []string
	}{
		{"POLICY", `CREATE POLICY p ON public.t USING ((note = 'TO x'::text));`, nil},
		{"POLICY", `CREATE POLICY "a TO b" ON "s TO"."t" AS RESTRICTIVE FOR UPDATE TO a, "B, c" USING (true) WITH CHECK (true);`,
			[]string{"a", "B, c"}},
		{"POLICY", `CREATE POLICY p ON public.t FOR INSERT TO a WITH CHECK (true);`, []string{"a"}},
		{"USER MAPPING", `CREATE USER MAPPING FOR "some one" SERVER elsewhere OPTIONS (password 'for x');`, []string{"some one"}},
		{"USER MAPPING", `CREATE USER MAPPING FOR public SERVER elsewhere;`, nil},
		{"TABLE", `CREATE TABLE t (note text DEFAULT 'TO x');`, nil},
	} {
		if got := namedRoles(archiveEntry{kind: test.kind, definition: test.definition}); !slices.Equal(got, test.want) {
			t.Errorf("%s names %q, want %q", test.definition, got, test.want)
		}
	}
}

func readFixture(t *testing.T, major string) []byte {
	t.Helper()
	archive, err := os.ReadFile(filepath.Join("testdata", "permissions-postgresql-"+major+".dump"))
	if err != nil {
		t.Fatal(err)
	}
	return archive
}
