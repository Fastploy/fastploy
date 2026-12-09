package volumes

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const growWorkID = "0a1b2c3d-0003-4000-8000-000000000003"

// fakeSystemd answers systemd-run and systemctl with the answers queued for each call, or with success.
type fakeSystemd struct {
	calls   []string
	answers map[string][]string
}

func (s *fakeSystemd) outside() Outside {
	return Outside{Binary: "/usr/local/bin/fastploy-agent", Poll: time.Millisecond,
		Run: func(_ context.Context, name string, args ...string) ([]byte, error) {
			call := strings.Join(append([]string{name}, args...), " ")
			s.calls = append(s.calls, call)
			if answers := s.answers[call]; len(answers) > 0 {
				s.answers[call] = answers[1:]
				if after, failed := strings.CutPrefix(answers[0], "error:"); failed {
					return []byte(after), errors.New("exit status 1")
				}
				return []byte(answers[0]), nil
			}
			return []byte("The volume filesystem is 70.0 GiB, was 47.0 GiB.\n"), nil
		}}
}

func growCommand(args string) string {
	return "systemd-run --wait --pipe --quiet --collect --unit fastploy-volumes-grow-" + growWorkID +
		" --property RuntimeMaxSec=3600 /usr/local/bin/fastploy-agent volumes grow" + args
}

// volumes.grow runs `fastploy-agent volumes grow` outside the sandbox, with the size for a loop file and without for
// a named device, and answers with what it printed.
func TestVolumesGrowRunsOutsideTheSandbox(t *testing.T) {
	for _, test := range []struct {
		size *int64
		args string
	}{{size(70 * GiB), " --size 75161927680"}, {nil, ""}} {
		systemd := &fakeSystemd{}
		outcome := systemd.outside().Grow()(ctx, v1.Work{ID: growWorkID, Kind: v1.KindVolumesGrow},
			&v1.VolumesGrow{SizeBytes: test.size})
		if outcome.State != v1.ResultSucceeded || !strings.Contains(outcome.Output, "70.0 GiB") {
			t.Fatalf("outcome %+v", outcome)
		}
		if !slices.Equal(systemd.calls, []string{growCommand(test.args)}) {
			t.Fatalf("calls %v", systemd.calls)
		}
	}
}

// A redelivery while the first growth still runs must not start a second beside it: the unit is named after the
// work item, so systemd refuses the second, which waits for the first and then runs again, finding it done.
func TestARedeliveredGrowthWaitsForTheOneRunning(t *testing.T) {
	start := growCommand(" --size 75161927680")
	unit := "fastploy-volumes-grow-" + growWorkID
	active := "systemctl is-active " + unit + ".service"
	systemd := &fakeSystemd{answers: map[string][]string{
		start:  {"error:Failed to start transient service unit: Unit " + unit + ".service was already loaded.\n"},
		active: {"active\n", "error:inactive\n"},
	}}
	outcome := systemd.outside().Grow()(ctx, v1.Work{ID: growWorkID, Kind: v1.KindVolumesGrow},
		&v1.VolumesGrow{SizeBytes: size(70 * GiB)})
	if outcome.State != v1.ResultSucceeded || !slices.Equal(systemd.calls, []string{start, active, active, start}) {
		t.Fatalf("outcome %+v, calls %v", outcome, systemd.calls)
	}
}

func TestAGrowthThatFailsSaysWhy(t *testing.T) {
	systemd := &fakeSystemd{answers: map[string][]string{growCommand(" --size 53687091200"): {
		"error:fastploy-agent: the loop file can grow by 2.0 GiB at most\n"}}}
	outcome := systemd.outside().Grow()(ctx, v1.Work{ID: growWorkID, Kind: v1.KindVolumesGrow},
		&v1.VolumesGrow{SizeBytes: size(50 * GiB)})
	if outcome.State != v1.ResultFailed || outcome.Error != "growth failed: exit status 1" ||
		!strings.Contains(outcome.Output, "can grow by 2.0 GiB at most") {
		t.Fatalf("outcome %+v", outcome)
	}
}
