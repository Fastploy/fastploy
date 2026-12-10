// Package install is `fastploy-agent install`, `repair` and `uninstall`: ordered, idempotent
// steps, each able to check whether it is done, apply itself, repair itself and undo itself, each reporting its
// progress to the control plane.
package install

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// Result is what a step reports with its last state: a detail a person reads.
type Result struct {
	Detail string
}

// Step is one install step. Every function may be nil: without Check the step always applies; without Repair, repair
// skips it; without Uninstall, there is nothing to undo.
type Step struct {
	// Number is the step's place, 1 to 12, which install prints.
	Number int
	Name   string
	// Agent marks the Agent's own steps: the preflight, its identity and its session. The cleanup work's UNINSTALL
	// keeps them, so the Agent can report and be finalized.
	Agent bool
	// Check says whether the step is already done as Apply leaves it, so a second install changes nothing.
	Check     func(ctx context.Context) (bool, error)
	Apply     func(ctx context.Context) (Result, error)
	Repair    func(ctx context.Context) (Result, error)
	Uninstall func(ctx context.Context) error
}

// Reporter tells the control plane, and the person at the terminal, each step's state. It never fails a step: the
// install goes on when a report does not arrive.
type Reporter interface {
	Report(ctx context.Context, step Step, progress v1.Progress)
}

// ErrStepFailed wraps the error of the step that stopped an install or a repair.
var ErrStepFailed = errors.New("install step failed")

// Install runs every step in order: a step that is done is reported SKIPPED, any other applies. It stops at the first
// step that fails, reported FAILED with the reason.
func Install(ctx context.Context, steps []Step, reporter Reporter) error {
	for _, step := range steps {
		if step.Check != nil {
			done, err := step.Check(ctx)
			if err != nil {
				return fail(ctx, reporter, step, Result{}, fmt.Errorf("check: %w", err))
			}
			if done {
				reporter.Report(ctx, step, progress(step, v1.ProgressSkipped, Result{Detail: "Already done."}))
				continue
			}
		}
		if err := run(ctx, reporter, step, step.Apply); err != nil {
			return err
		}
	}
	return nil
}

// Repair runs each step's repair in order and stops at the first that fails. A step without one is SKIPPED.
func Repair(ctx context.Context, steps []Step, reporter Reporter) error {
	for _, step := range steps {
		if step.Repair == nil {
			reporter.Report(ctx, step, progress(step, v1.ProgressSkipped, Result{Detail: "Repair keeps it as it is."}))
			continue
		}
		if err := run(ctx, reporter, step, step.Repair); err != nil {
			return err
		}
	}
	return nil
}

// Uninstall undoes the steps in reverse order. It goes on past a step that fails, so one fault leaves as little behind
// as it can, and returns every failure.
func Uninstall(ctx context.Context, steps []Step) error {
	var failures []error
	for _, step := range slices.Backward(steps) {
		if step.Uninstall == nil {
			continue
		}
		if err := step.Uninstall(ctx); err != nil {
			failures = append(failures, fmt.Errorf("step %d, %s: %w", step.Number, step.Name, err))
		}
	}
	return errors.Join(failures...)
}

func run(ctx context.Context, reporter Reporter, step Step, apply func(context.Context) (Result, error)) error {
	reporter.Report(ctx, step, progress(step, v1.ProgressRunning, Result{}))
	result, err := apply(ctx)
	if err != nil {
		return fail(ctx, reporter, step, result, err)
	}
	reporter.Report(ctx, step, progress(step, v1.ProgressSucceeded, result))
	return nil
}

func fail(ctx context.Context, reporter Reporter, step Step, result Result, err error) error {
	if result.Detail == "" {
		result.Detail = err.Error()
	}
	reporter.Report(ctx, step, progress(step, v1.ProgressFailed, result))
	return fmt.Errorf("%w: step %d, %s: %w", ErrStepFailed, step.Number, step.Name, err)
}

// detailLimit is the most a progress detail carries (detailZodModel).
const detailLimit = 4000

func progress(step Step, state string, result Result) v1.Progress {
	var detail *string
	if result.Detail != "" {
		text := result.Detail
		if len(text) > detailLimit {
			text = strings.ToValidUTF8(text[:detailLimit-3], "") + "…"
		}
		detail = &text
	}
	return v1.Progress{Step: step.Name, State: state, Detail: detail}
}
