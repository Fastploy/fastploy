package runtime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"syscall"
	"testing"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// corpusDirectory is the runtime's rollout scenario corpus, whose verdicts
// the control plane's decide() is held to (src/server/runtime/rollout-decide.utils.unit.spec.ts).
const corpusDirectory = "../../../src/__tests__/fixtures/runtime-rollouts"

type corpusReplica struct {
	ID             string  `json:"id"`
	Phase          string  `json:"phase"`
	Restarts       int     `json:"restarts"`
	LastExitCode   *int    `json:"lastExitCode"`
	LastExitSignal *string `json:"lastExitSignal"`
	LastExitOOM    *bool   `json:"lastExitOomKilled"`
	Message        *string `json:"message"`
}

type corpusCheck struct {
	HTTP *struct {
		Path string `json:"path"`
		Port int    `json:"port"`
	} `json:"http"`
	TCP *struct {
		Port int `json:"port"`
	} `json:"tcp"`
}

type corpusScenario struct {
	Scenario string `json:"scenario"`
	Frames   []struct {
		Facts struct {
			Rollout struct {
				Startup   *corpusCheck `json:"startup"`
				Readiness *corpusCheck `json:"readiness"`
			} `json:"rollout"`
			Replicas []corpusReplica `json:"replicas"`
		} `json:"facts"`
	} `json:"frames"`
}

// The phases a Replica row takes: the Agent's, PENDING before its first report and LOST once a snapshot lacks it.
var corpusPhases = []string{v1.PhasePulling, v1.PhaseStarting, v1.PhaseRunning, v1.PhaseBackoff, v1.PhaseStopped,
	v1.PhaseFailed, "PENDING", "LOST"}

var (
	pulledMessage = regexp.MustCompile(`^the image (\S+) could not be pulled: (.+); Fastploy tries again in (\S+)\.$`)
	checkMessage  = regexp.MustCompile(`^The (startup|readiness) check fails: (.*)$`)
	answered      = regexp.MustCompile(`^GET (\S+) on port (\d+) answered (\d{3}): $`)
	refused       = regexp.MustCompile(`^nothing answers on port (\d+) `)
)

// TestTheRolloutCorpusIsInTheAgentsWords replays each Replica of the corpus through the Agent's own code: an exit
// through exitReason and the back-off, a failed pull through the supervisor's words, and a failed check through the
// real HTTP check or the dial failure it reports. A message the Agent would word otherwise fails here, so decide(),
// which reads these words, is tested on what Agents send.
func TestTheRolloutCorpusIsInTheAgentsWords(t *testing.T) {
	files, err := filepath.Glob(filepath.Join(corpusDirectory, "*.json"))
	if err != nil || len(files) != 17 {
		t.Fatalf("corpus: %d files, %v", len(files), err)
	}
	messages := 0
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var scenario corpusScenario
		if err := json.Unmarshal(raw, &scenario); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		for index, frame := range scenario.Frames {
			for _, replica := range frame.Facts.Replicas {
				where := fmt.Sprintf("%s decision %d, %s", scenario.Scenario, index, replica.ID)
				checkReplica(t, where, replica, frame.Facts.Rollout.Startup, frame.Facts.Rollout.Readiness)
				if replica.Message != nil {
					messages++
				}
			}
		}
	}
	if messages == 0 {
		t.Fatal("the corpus holds no message")
	}
}

func checkReplica(t *testing.T, where string, replica corpusReplica, startup, readiness *corpusCheck) {
	t.Helper()
	if !slices.Contains(corpusPhases, replica.Phase) {
		t.Errorf("%s: phase %q", where, replica.Phase)
	}
	if replica.LastExitCode != nil {
		want := signalName(*replica.LastExitCode)
		if (want == nil) != (replica.LastExitSignal == nil) || (want != nil && *want != *replica.LastExitSignal) {
			t.Errorf("%s: signal %v for exit code %d", where, replica.LastExitSignal, *replica.LastExitCode)
		}
	}
	if replica.Message == nil {
		return
	}
	if want := agentWords(t, replica, startup, readiness); want != *replica.Message {
		t.Errorf("%s:\n got %q\nwant %q", where, *replica.Message, want)
	}
}

// agentWords is the message the Agent sends for what the Replica's row says happened.
func agentWords(t *testing.T, replica corpusReplica, startup, readiness *corpusCheck) string {
	t.Helper()
	message := *replica.Message
	if match := pulledMessage.FindStringSubmatch(message); match != nil {
		pull := fmt.Errorf("the image %s could not be pulled: %w", match[1], errors.New(match[2]))
		return fmt.Sprintf("%s; Fastploy tries again in %s.", pull, backoff(1))
	}
	if match := checkMessage.FindStringSubmatch(message); match != nil {
		check := readiness
		if match[1] == "startup" {
			check = startup
		}
		return fmt.Sprintf("The %s check fails: %s", match[1], replayCheck(t, match[2], check))
	}
	if replica.Phase == v1.PhaseBackoff && replica.LastExitCode != nil {
		exit := Exit{Code: *replica.LastExitCode, OOMKilled: replica.LastExitOOM != nil && *replica.LastExitOOM}
		return fmt.Sprintf("%s; it starts again in %s.", exitReason(exit, nil), backoff(replica.Restarts))
	}
	t.Errorf("no Agent words for %q", message)
	return ""
}

// replayCheck runs the Agent's check the way the corpus says it failed: an HTTP answer with the recorded status, or a
// dial the container refused, and answers the check's error.
func replayCheck(t *testing.T, failure string, check *corpusCheck) string {
	t.Helper()
	if check == nil {
		t.Errorf("a check failed that the rollout does not have: %q", failure)
		return ""
	}
	if match := answered.FindStringSubmatch(failure); match != nil && check.HTTP != nil {
		status, _ := strconv.Atoi(match[3])
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
		}))
		defer server.Close()
		checks := Checks{Dial: func(ctx context.Context, _ int, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
		}}
		return errorText(checks.http(context.Background(), 1, v1.HTTPProbe{Path: check.HTTP.Path, Port: check.HTTP.Port}))
	}
	if match := refused.FindStringSubmatch(failure); match != nil {
		port, _ := strconv.Atoi(match[1])
		checks := Checks{
			Dial: func(context.Context, int, string) (net.Conn, error) {
				address := &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: port}
				return nil, &net.OpError{Op: "dial", Net: "tcp", Addr: address,
					Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
			},
			// The corpus names no listening ports.
			Ports: func(int) []int { return nil },
		}
		return errorText(checks.tcp(context.Background(), 1, port))
	}
	t.Errorf("a check failure the Agent does not word this way: %q", failure)
	return ""
}

func errorText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}
