package install

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

type recordingReporter struct{ lines []string }

func (r *recordingReporter) Report(_ context.Context, step Step, progress v1.Progress) {
	line := step.Name + " " + progress.State
	if progress.Detail != nil {
		line += ": " + *progress.Detail
	}
	r.lines = append(r.lines, line)
}

func done(context.Context) (bool, error) { return true, nil }

func TestInstallStopsAtTheFirstFailedStepAndSaysWhy(t *testing.T) {
	ran := []string{}
	apply := func(name string, err error) func(context.Context) (Result, error) {
		return func(context.Context) (Result, error) { ran = append(ran, name); return Result{}, err }
	}
	steps := []Step{
		{Number: 1, Name: "one", Apply: apply("one", nil)},
		{Number: 2, Name: "two", Check: done, Apply: apply("two", nil)},
		{Number: 3, Name: "three", Apply: apply("three", errors.New("no space left"))},
		{Number: 4, Name: "four", Apply: apply("four", nil)},
	}
	reporter := &recordingReporter{}
	err := Install(ctx, steps, reporter)
	if !errors.Is(err, ErrStepFailed) || err.Error() != "install step failed: step 3, three: no space left" {
		t.Fatalf("error %v", err)
	}
	if !slices.Equal(ran, []string{"one", "three"}) {
		t.Fatalf("ran %v", ran)
	}
	want := []string{"one RUNNING", "one SUCCEEDED", "two SKIPPED: Already done.", "three RUNNING",
		"three FAILED: no space left"}
	if !slices.Equal(reporter.lines, want) {
		t.Fatalf("reports %v", reporter.lines)
	}
}

func TestACheckThatFailsFailsItsStep(t *testing.T) {
	steps := []Step{{Number: 5, Name: "firewall", Check: func(context.Context) (bool, error) {
		return false, errors.New("permission denied")
	}}}
	reporter := &recordingReporter{}
	if err := Install(ctx, steps, reporter); err == nil || !strings.Contains(err.Error(), "check: permission denied") {
		t.Fatalf("error %v", err)
	}
	if !slices.Equal(reporter.lines, []string{"firewall FAILED: check: permission denied"}) {
		t.Fatalf("reports %v", reporter.lines)
	}
}

// A step's own detail wins over its error, as the preflight's list of refusals does.
func TestAFailedStepReportsItsDetail(t *testing.T) {
	steps := []Step{{Number: 1, Name: "preflight", Apply: func(context.Context) (Result, error) {
		return Result{Detail: "ufw: active"}, errors.New("refused")
	}}}
	var got []v1.Progress
	reporter := reporterFunc(func(progress v1.Progress) { got = append(got, progress) })
	_ = Install(ctx, steps, reporter)
	if len(got) != 2 || *got[1].Detail != "ufw: active" {
		t.Fatalf("reports %+v", got)
	}
}

type reporterFunc func(v1.Progress)

func (f reporterFunc) Report(_ context.Context, _ Step, progress v1.Progress) { f(progress) }

func TestRepairSkipsStepsWithoutARepair(t *testing.T) {
	repaired := 0
	steps := []Step{
		{Number: 2, Name: "enroll", Apply: func(context.Context) (Result, error) { t.Fatal("applied"); return Result{}, nil }},
		{Number: 4, Name: "packages", Repair: func(context.Context) (Result, error) { repaired++; return Result{}, nil }},
	}
	reporter := &recordingReporter{}
	if err := Repair(ctx, steps, reporter); err != nil || repaired != 1 {
		t.Fatalf("error %v, repaired %d", err, repaired)
	}
	if !slices.Equal(reporter.lines, []string{"enroll SKIPPED: Repair keeps it as it is.", "packages RUNNING", "packages SUCCEEDED"}) {
		t.Fatalf("reports %v", reporter.lines)
	}
}

// One fault must not leave the rest behind: uninstall goes on, in reverse order, and returns every failure.
func TestUninstallRunsInReverseAndGoesOnPastAFailure(t *testing.T) {
	order := []int{}
	undo := func(number int, err error) func(context.Context) error {
		return func(context.Context) error { order = append(order, number); return err }
	}
	steps := []Step{
		{Number: 2, Name: "enroll", Uninstall: undo(2, nil)},
		{Number: 3, Name: "session"},
		{Number: 4, Name: "packages", Uninstall: undo(4, errors.New("read-only file system"))},
		{Number: 5, Name: "firewall", Uninstall: undo(5, errors.New("nft failed"))},
	}
	err := Uninstall(ctx, steps)
	if !slices.Equal(order, []int{5, 4, 2}) {
		t.Fatalf("order %v", order)
	}
	if err == nil || err.Error() != "step 5, firewall: nft failed\nstep 4, packages: read-only file system" {
		t.Fatalf("error %v", err)
	}
}

func TestALongDetailIsCutWithinTheLimitAtACharacter(t *testing.T) {
	detail := strings.Repeat("é", 3000)
	progress := progress(Step{Name: "preflight"}, v1.ProgressFailed, Result{Detail: detail})
	if len(*progress.Detail) > detailLimit || !utf8.ValidString(*progress.Detail) || !strings.HasSuffix(*progress.Detail, "…") {
		t.Fatalf("detail of %d bytes", len(*progress.Detail))
	}
}
