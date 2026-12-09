package initproc

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"
)

// TestExpandTable holds Expand to its expansion table, which the Redis and PostgreSQL templates rely on.
func TestExpandTable(t *testing.T) {
	values := map[string]string{"VAR_A": "A", "VAR_B": "B", "VAR_C": "C", "VAR_REF": "$(VAR_A)", "VAR_EMPTY": ""}
	lookup := func(name string) (string, bool) {
		value, ok := values[name]
		return value, ok
	}
	cases := []struct{ name, input, want string }{
		{"whole string", "$(VAR_A)", "A"},
		{"repeat", "$(VAR_A)-$(VAR_A)", "A-A"},
		{"multiple repeats", "$(VAR_A)-$(VAR_B)-$(VAR_B)-$(VAR_B)-$(VAR_A)", "A-B-B-B-A"},
		{"beginning", "$(VAR_A)-1", "A-1"},
		{"middle", "___$(VAR_B)___", "___B___"},
		{"end", "___$(VAR_C)", "___C"},
		{"compound", "$(VAR_A)_$(VAR_B)_$(VAR_C)", "A_B_C"},
		{"escape & expand", "$$(VAR_B)_$(VAR_A)", "$(VAR_B)_A"},
		{"compound escape", "$$(VAR_A)_$$(VAR_B)", "$(VAR_A)_$(VAR_B)"},
		{"mixed in escapes", "f000-$$VAR_A", "f000-$VAR_A"},
		{"backslash escape ignored", "foo\\$(VAR_C)bar", "foo\\Cbar"},
		{"backslash escape ignored twice", "foo\\\\$(VAR_C)bar", "foo\\\\Cbar"},
		{"lots of backslashes", "foo\\\\\\\\$(VAR_A)bar", "foo\\\\\\\\Abar"},
		{"nested var references", "$(VAR_A$(VAR_B))", "$(VAR_A$(VAR_B))"},
		{"nested var references second type", "$(VAR_A$(VAR_B)", "$(VAR_A$(VAR_B)"},
		{"value is a reference", "$(VAR_REF)", "$(VAR_A)"},
		{"value is a reference x 2", "%%$(VAR_REF)--$(VAR_REF)%%", "%%$(VAR_A)--$(VAR_A)%%"},
		{"empty var", "foo$(VAR_EMPTY)bar", "foobar"},
		{"unterminated expression", "foo$(VAR_Awhoops!", "foo$(VAR_Awhoops!"},
		{"expression without operator", "f00__(VAR_A)__", "f00__(VAR_A)__"},
		{"shell special vars pass through", "$?_boo_$!", "$?_boo_$!"},
		{"bare operators are ignored", "$VAR_A", "$VAR_A"},
		{"undefined vars are passed through", "$(VAR_DNE)", "$(VAR_DNE)"},
		{"multiple (even) operators, var undefined", "$$$$$$(BIG_MONEY)", "$$$(BIG_MONEY)"},
		{"multiple (even) operators, var defined", "$$$$$$(VAR_A)", "$$$(VAR_A)"},
		{"multiple (odd) operators, var undefined", "$$$$$$$(GOOD_ODDS)", "$$$$(GOOD_ODDS)"},
		{"multiple (odd) operators, var defined", "$$$$$$$(VAR_A)", "$$$A"},
		{"missing open expression", "$VAR_A)", "$VAR_A)"},
		{"shell syntax ignored", "${VAR_A}", "${VAR_A}"},
		{"trailing incomplete expression not consumed", "$(VAR_B)_______$(A", "B_______$(A"},
		{"trailing incomplete expression, no content", "$(VAR_C)_______$(", "C_______$("},
		{"operator at end of input string is preserved", "$(VAR_A)foobarzab$", "Afoobarzab$"},
		{"shell escaped incomplete expr", "foo-\\$(VAR_A", "foo-\\$(VAR_A"},
		{"lots of $( in middle", "--$($($($($--", "--$($($($($--"},
		{"lots of $( in beginning", "$($($($($--foo$(", "$($($($($--foo$("},
		{"lots of $( at end", "foo0--$($($($(", "foo0--$($($($("},
		{"escaped operators in variable names are not escaped", "$(foo$$var)", "$(foo$$var)"},
		{"newline not expanded", "\n", "\n"},
		{"empty name", "$()", "$()"},
	}
	for _, c := range cases {
		if got := Expand(c.input, lookup); got != c.want {
			t.Errorf("%s: Expand(%q) = %q, want %q", c.name, c.input, got, c.want)
		}
	}
}

func TestEnvFileRoundTrips(t *testing.T) {
	variables := []Variable{{"REDIS_PASSWORD", "p@ss word"}, {"MULTILINE", "a\nb"}, {"EMPTY", ""}, {"EQ", "x=y"}}
	data, err := EncodeEnv(variables)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := DecodeEnv(data)
	if err != nil || !slices.Equal(decoded, variables) {
		t.Fatalf("decoded %v, %v", decoded, err)
	}
	for _, bad := range []Variable{{"", "x"}, {"A=B", "x"}, {"A\x00", "x"}, {"A", "x\x00y"}, {"A\n", "x"}} {
		if _, err := EncodeEnv([]Variable{bad}); err == nil {
			t.Errorf("%q was encoded", bad.Name)
		}
	}
	for _, bad := range []string{"A=1", "=1\x00", "NOEQUALS\x00"} {
		if _, err := DecodeEnv([]byte(bad)); err == nil {
			t.Errorf("%q was decoded", bad)
		}
	}
	if decoded, err := DecodeEnv(nil); err != nil || decoded != nil {
		t.Errorf("an empty file: %v, %v", decoded, err)
	}
}

func TestMergeEnvReplacesInPlace(t *testing.T) {
	got := MergeEnv([]string{"PATH=/bin", "HOME=/root", "REDIS_PASSWORD=image"},
		[]Variable{{"REDIS_PASSWORD", "sealed"}, {"NEW", "1"}, {"NEW", "2"}})
	want := []string{"PATH=/bin", "HOME=/root", "REDIS_PASSWORD=sealed", "NEW=2"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestPrepareExpandsAndFindsTheProgram(t *testing.T) {
	var searched string
	find := func(name, path string) (string, error) {
		searched = path
		if name != "redis-server" {
			return "", errors.New("not found")
		}
		return "/usr/local/bin/redis-server", nil
	}
	program, argv, env, err := Prepare([]string{"redis-server", "--requirepass", "$(REDIS_PASSWORD)", "$$(KEPT)"},
		[]string{"PATH=/usr/local/bin:/bin"}, []Variable{{"REDIS_PASSWORD", "s3cret"}}, find)
	if err != nil {
		t.Fatal(err)
	}
	if program != "/usr/local/bin/redis-server" || searched != "/usr/local/bin:/bin" {
		t.Errorf("program %s searched on %s", program, searched)
	}
	if !slices.Equal(argv, []string{"redis-server", "--requirepass", "s3cret", "$(KEPT)"}) {
		t.Errorf("argv %q", argv)
	}
	if !slices.Equal(env, []string{"PATH=/usr/local/bin:/bin", "REDIS_PASSWORD=s3cret"}) {
		t.Errorf("env %q", env)
	}
	if _, _, _, err := Prepare(nil, nil, nil, find); err == nil {
		t.Error("nothing to run was prepared")
	}
	if _, _, _, err := Prepare([]string{"missing"}, nil, nil, find); err == nil {
		t.Error("a missing program was prepared")
	}
}

func TestLookPath(t *testing.T) {
	directory := t.TempDir()
	if got, err := LookPath("/abs/prog", ""); err != nil || got != "/abs/prog" {
		t.Errorf("a path with a slash: %s, %v", got, err)
	}
	if _, err := LookPath("no-such-program-here", directory); err == nil {
		t.Error("a missing program was found")
	}
	if got, err := LookPath("sh", ""); err != nil || got == "" {
		t.Errorf("sh on the default PATH: %s, %v", got, err)
	}
}

// TestDropPrivileges drops a child process of the test to nobody when the test runs as root, as the runtime check's
// container does, and is refused otherwise: a process that is not root cannot change its groups.
func TestDropPrivileges(t *testing.T) {
	if os.Getenv("FASTPLOY_DROP_PRIVILEGES_CHILD") == "1" {
		if err := DropPrivileges(CheckUser); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		os.Exit(0)
	}
	if os.Geteuid() != 0 {
		if err := DropPrivileges(CheckUser); err == nil || !strings.Contains(err.Error(), "setgroups") {
			t.Fatalf("DropPrivileges without root = %v, want the refusal of setgroups", err)
		}
		return
	}
	child := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestDropPrivileges$")
	child.Env = append(os.Environ(), "FASTPLOY_DROP_PRIVILEGES_CHILD=1")
	if output, err := child.CombinedOutput(); err != nil {
		t.Fatalf("dropping to %d: %v: %s", CheckUser, err, output)
	}
}
