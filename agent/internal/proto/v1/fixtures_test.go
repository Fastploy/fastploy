package v1

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// src/shared/agent-protocol/v1/fixtures.unit.spec.ts holds the control plane's Zod schemas to the same files, so
// a field renamed, retyped, added or dropped on either side fails one of the two suites.

const testdata = "../../../protocol/v1/testdata"

// messages maps each fixture that is not a work item or a result to the struct it is.
var messages = map[string]func() any{
	"artifact.country-ranges.json":  func() any { return new(CountryRanges) },
	"build-secrets.json":            func() any { return new(BuildSecrets) },
	"capabilities.json":             func() any { return new(capabilityList) },
	"challenge.json":                func() any { return new(Challenge) },
	"enroll.answer.json":            func() any { return new(EnrollAnswer) },
	"enroll.request.json":           func() any { return new(EnrollRequest) },
	"error.json":                    func() any { return new(ErrorAnswer) },
	"exec.exit.json":                func() any { return new(ExecExit) },
	"exec.request.json":             func() any { return new(ExecRequest) },
	"exec.resize.json":              func() any { return new(ExecResize) },
	"hello.first-start.json":        func() any { return new(Hello) },
	"hello.json":                    func() any { return new(Hello) },
	"image.resolve.json":            func() any { return new(ImageResolve) },
	"image.resolved.json":           func() any { return new(ImageResolved) },
	"installed.json":                func() any { return new(Installed) },
	"kinds.json":                    func() any { return new(kindList) },
	"log.entry.json":                func() any { return new(LogEntry) },
	"progress.json":                 func() any { return new(Progress) },
	"progress.preflight.json":       func() any { return new(Progress) },
	"proxy.stats.json":              func() any { return new(ProxyStats) },
	"recorded.json":                 func() any { return new(Recorded) },
	"refusal.json":                  func() any { return new(Refusal) },
	"report.facts.json":             func() any { return new(FactsReport) },
	"report.mesh.json":              func() any { return new(MeshReport) },
	"report.runtime.answer.json":    func() any { return new(RuntimeRecorded) },
	"report.runtime.events.json":    func() any { return new(RuntimeReport) },
	"report.runtime.heartbeat.json": func() any { return new(RuntimeReport) },
	"report.runtime.snapshot.json":  func() any { return new(RuntimeReport) },
	"report.security.json":          func() any { return new(SecurityReport) },
	"report.storage.json":           func() any { return new(StorageReport) },
	"runtime.containers.json":       func() any { return new(RuntimeContainers) },
	"runtime.stats.json":            func() any { return new(RuntimeStats) },
	"sealed-bundle.json":            func() any { return new(SealedBundle) },
	"storage-key.json":              func() any { return new(StorageKey) },
	"welcome.json":                  func() any { return new(Welcome) },
}

type capabilityList struct {
	Capabilities []Capability `json:"capabilities"`
}

type kindList struct {
	Kinds       []Kind `json:"kinds"`
	Provisional []Kind `json:"provisional"`
	// Capabilities names, for each kind, what an Agent must name in its hello to be sent it; null for none.
	Capabilities map[Kind]*Capability `json:"capabilities"`
}

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(testdata, name))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func compact(t *testing.T, data []byte) []byte {
	t.Helper()
	var out bytes.Buffer
	if err := json.Compact(&out, data); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func encode(t *testing.T, v any) []byte {
	t.Helper()
	data, err := Encode(v)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// assertBytes fails unless got is the fixture, byte for byte once the fixture's whitespace is removed: the same
// fields, in the same order, with the same values.
func assertBytes(t *testing.T, name string, got, fixtureData []byte) {
	t.Helper()
	if want := compact(t, fixtureData); !bytes.Equal(got, want) {
		t.Fatalf("%s does not encode back to itself:\n got: %s\nwant: %s", name, got, want)
	}
}

// roundTripWork decodes a work item and its payload strictly and encodes both back.
func roundTripWork(t *testing.T, name string, data []byte) Work {
	t.Helper()
	var work Work
	if err := Decode(data, &work); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	payload, err := work.DecodePayload()
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	work.Payload = encode(t, payload)
	assertBytes(t, name, encode(t, work), data)
	return work
}

func roundTripResult(t *testing.T, name string, data []byte) {
	t.Helper()
	var result Result
	if err := Decode(data, &result); err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	kind := Kind(strings.TrimSuffix(strings.TrimPrefix(name, "result."), ".json"))
	if name == "result.json" {
		if string(result.Data) != "null" {
			t.Fatalf("result.json: data %s, want null", result.Data)
		}
	} else {
		data := ResultData(kind)
		if data == nil {
			t.Fatalf("%s: kind %q has no result data", name, kind)
		}
		if err := Decode(result.Data, data); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		result.Data = encode(t, data)
	}
	assertBytes(t, name, encode(t, result), data)
}

func TestEveryFixtureDecodesStrictlyAndEncodesBackByteForByte(t *testing.T) {
	names, err := filepath.Glob(filepath.Join(testdata, "*.json"))
	if err != nil || len(names) == 0 {
		t.Fatalf("no fixtures in %s: %v", testdata, err)
	}
	for _, path := range names {
		name := filepath.Base(path)
		t.Run(name, func(t *testing.T) {
			data := fixture(t, name)
			switch {
			case name == "work-list.json":
				var list WorkList
				if err := Decode(data, &list); err != nil {
					t.Fatal(err)
				}
				for i := range list.Work {
					list.Work[i] = roundTripWork(t, name, encode(t, list.Work[i]))
				}
				assertBytes(t, name, encode(t, list), data)
			case strings.HasPrefix(name, "work."):
				work := roundTripWork(t, name, data)
				if want := "work." + string(work.Kind) + ".json"; want != name {
					t.Fatalf("%s holds a %s item", name, work.Kind)
				}
			case strings.HasPrefix(name, "result."):
				roundTripResult(t, name, data)
			default:
				newMessage, ok := messages[name]
				if !ok {
					t.Fatalf("%s is not a message this test knows: add it to messages", name)
				}
				value := newMessage()
				if err := Decode(data, value); err != nil {
					t.Fatal(err)
				}
				assertBytes(t, name, encode(t, value), data)
			}
		})
	}
}

func TestCapabilitiesAreTheSharedList(t *testing.T) {
	var list capabilityList
	if err := Decode(fixture(t, "capabilities.json"), &list); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(list.Capabilities, Capabilities) {
		t.Fatalf("capabilities differ from capabilities.json:\n Go: %v\nfixture: %v", Capabilities, list.Capabilities)
	}
	if !slices.IsSorted(Capabilities) {
		t.Fatal("keep Capabilities alphabetical")
	}
}

func TestKindsAreTheSharedListAndEachHasAWorkFixture(t *testing.T) {
	var list kindList
	if err := Decode(fixture(t, "kinds.json"), &list); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(list.Kinds, Kinds()) {
		t.Fatalf("kinds differ from kinds.json:\n Go: %v\nfixture: %v", Kinds(), list.Kinds)
	}
	if !slices.Equal(list.Provisional, ProvisionalKinds()) {
		t.Fatalf("provisional kinds differ from kinds.json:\n Go: %v\nfixture: %v", ProvisionalKinds(), list.Provisional)
	}
	for _, kind := range Kinds() {
		if _, err := os.Stat(filepath.Join(testdata, "work."+string(kind)+".json")); err != nil {
			t.Errorf("kind %s has no work fixture: %v", kind, err)
		}
		named, listed := list.Capabilities[kind]
		var want Capability
		if named != nil {
			want = *named
		}
		if !listed || want != kind.Capability() || (want != "" && !want.Known()) {
			t.Errorf("kind %s needs capability %q in Go, %v in kinds.json", kind, kind.Capability(), named)
		}
	}
	if len(list.Capabilities) != len(Kinds()) {
		t.Errorf("kinds.json names capabilities for %d kinds, not %d", len(list.Capabilities), len(Kinds()))
	}
}

func TestHelloCapabilitiesAreKnown(t *testing.T) {
	var hello Hello
	if err := Decode(fixture(t, "hello.json"), &hello); err != nil {
		t.Fatal(err)
	}
	for _, capability := range hello.Capabilities {
		if !capability.Known() {
			t.Errorf("hello.json names unknown capability %q", capability)
		}
	}
	if Capability("mesh.ice").Known() {
		t.Fatal("mesh.ice joins with the relay (MS5), not before")
	}
}

func TestDecodeRefusesWhatProtocolOneDoesNotSay(t *testing.T) {
	refusal := `{"refused":"fenced","protocol":{"min":1,"max":1}}`
	for name, check := range map[string]struct {
		input  string
		target func() any
	}{
		"an unknown field":                  {`{"refused":"fenced","protocol":{"min":1,"max":1},"extra":1}`, func() any { return new(Refusal) }},
		"a second value":                    {refusal + ` {}`, func() any { return new(Refusal) }},
		"a closing bracket after the value": {refusal + `]`, func() any { return new(Refusal) }},
		"garbage after the value":           {refusal + `}garbage`, func() any { return new(Refusal) }},
		"a nested unknown field":            {`{"refused":"fenced","protocol":{"min":1,"max":1,"preferred":1}}`, func() any { return new(Refusal) }},
		"a field of the wrong type":         {`{"refused":"fenced","protocol":{"min":"1","max":1}}`, func() any { return new(Refusal) }},
		"a missing field":                   {`{"refused":"fenced"}`, func() any { return new(Refusal) }},
		"a missing nested field":            {`{"refused":"fenced","protocol":{"min":1}}`, func() any { return new(Refusal) }},
		"an empty object":                   {`{}`, func() any { return new(Challenge) }},
		"null":                              {`null`, func() any { return new(Challenge) }},
		"null for an object field":          {`{"refused":"fenced","protocol":null}`, func() any { return new(Refusal) }},
		"null for a list":                   {`{"work":null}`, func() any { return new(WorkList) }},
		"null for a string":                 {`{"challenge":null}`, func() any { return new(Challenge) }},
		"a key in another case":             {`{"Challenge":"x"}`, func() any { return new(Challenge) }},
		"a duplicate key":                   {`{"challenge":"x","challenge":"y"}`, func() any { return new(Challenge) }},
		"a duplicate key in a map": {`{"m":{"a":1,"a":2}}`, func() any {
			return new(struct {
				M map[string]int `json:"m"`
			})
		}},
		"a list for an object": {`[]`, func() any { return new(Challenge) }},
	} {
		t.Run(name, func(t *testing.T) {
			if err := Decode([]byte(check.input), check.target()); err == nil {
				t.Fatalf("decoded %s", check.input)
			}
		})
	}
}

// Protocol 1's security report always sends blockedDrops, even when empty.
func TestSecurityReportAlwaysSendsBlockedDrops(t *testing.T) {
	var report map[string]any
	if err := json.Unmarshal(fixture(t, "report.security.json"), &report); err != nil {
		t.Fatal(err)
	}
	delete(report["firewall"].(map[string]any), "blockedDrops")
	without, _ := json.Marshal(report)
	if err := Decode(without, new(SecurityReport)); err == nil {
		t.Fatal("decoded a security report without blockedDrops")
	}
	if encoded := encode(t, SecurityReport{}); !strings.Contains(string(encoded), `"blockedDrops":null`) {
		t.Fatalf("encoded %s", encoded)
	}
}

func TestDecodeTakesNullWherePointersAllowItAndAnyValueAsAPayload(t *testing.T) {
	var welcome Welcome
	if err := Decode([]byte(`{"protocol":1,"sessionId":"s","desired":{"securityRevision":null,"meshRevision":null,"bundleVersion":null}}`), &welcome); err != nil {
		t.Fatal(err)
	}
	var result Result
	if err := Decode([]byte(`{"workId":"w","attempt":1,"state":"SUCCEEDED","output":null,"error":null,"data":{"removed":1,"nested":[1,{"a":null}]}}`), &result); err != nil {
		t.Fatal(err)
	}
	if string(result.Data) != `{"removed":1,"nested":[1,{"a":null}]}` {
		t.Fatalf("data %s", result.Data)
	}
}

func TestDecodePayloadRefusesAMismatchedItem(t *testing.T) {
	revision := "r1"
	for name, work := range map[string]Work{
		"an unknown kind":                 {Kind: "volumes.shrink", Payload: json.RawMessage(`{}`)},
		"an operation with a revision":    {Kind: KindReboot, Revision: &revision, Payload: json.RawMessage(`{"kernel":null,"fallbackKernel":null}`)},
		"a document without one":          {Kind: KindMeshConfig, Payload: json.RawMessage(`{"self":null,"peers":[]}`)},
		"a payload with an unknown field": {Kind: KindCleanup, Payload: json.RawMessage(`{"mode":"UNINSTALL","eraseData":false,"networkMode":"MANAGED"}`)},
		"a payload of another kind":       {Kind: KindTerminalOpen, Payload: json.RawMessage(`{"member":"test-bed-2"}`)},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := work.DecodePayload(); err == nil {
				t.Fatalf("decoded %+v", work)
			}
		})
	}
}

func TestEncodeKeepsHTMLCharacters(t *testing.T) {
	detail := "<1 CPU & less>"
	got := encode(t, Progress{Step: "preflight", State: "FAILED", Detail: &detail})
	if want := `{"step":"preflight","state":"FAILED","detail":"<1 CPU & less>"}`; string(got) != want {
		t.Fatalf("got %s, want %s", got, want)
	}
}
