package work

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"
	"unicode/utf8"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

const (
	// keepEntries is how long a finished, acknowledged entry is kept, so a late second delivery is still answered
	// from the journal.
	keepEntries = 7 * 24 * time.Hour
	// every is how often the Agent asks for its pending work without being woken, in case a wake-up was lost, and
	// prunes its journal.
	every = 5 * time.Minute
	// maxWorkBytes bounds one item POSTed to agent:80/v1/work; a security.desired document is the largest, under
	// 1 MiB.
	maxWorkBytes = 2 << 20
	// maxOutputBytes and maxErrorBytes keep a result within result.json's limits (65,536 and 4,000 characters).
	maxOutputBytes = 16 << 10
	maxErrorBytes  = 4000
)

// The errors a result carries when the Agent answers an item without running it.
const (
	interruptedError = "The Agent stopped while it ran this item, so it did not run it again."
	lateError        = "The item's deadline passed before the Agent could start it."
	damagedError     = "The Agent's record of this item is damaged, so it did not run it again: it may have run."
)

// ErrUnknownWork is the control plane's answer to a result for an item it does not know: the Agent stops sending it.
var ErrUnknownWork = errors.New("the control plane does not know this work item")

// ErrNotJournalled is Finish's answer for an item the journal does not hold, such as one pruned after it ended.
var ErrNotJournalled = errors.New("not in the journal")

// ErrResultRefused is the control plane's refusal of a result it will never take (400, 413): sending it again cannot
// help, so the Agent logs it and stops.
var ErrResultRefused = errors.New("the control plane refuses this result")

// Outcome is how an executor's run ended: SUCCEEDED, FAILED, or RESTARTING before a reboot. Data is the kind's result
// data (v1.ResultData), nil for kinds without one. RUNNING hands the item over: the executor started something that
// outlives this Agent, such as an update that replaces it, and whoever learns how it ended finishes the item with
// Runner.Finish; the item stays RUNNING until then, also across a restart that Config.Held claims it for.
type Outcome struct {
	State  string
	Output string
	Error  string
	Data   any
}

// Failed is the outcome of a run that failed with err.
func Failed(err error) Outcome { return Outcome{State: v1.ResultFailed, Error: err.Error()} }

// Executor runs one kind of work, with its payload decoded into the kind's struct.
type Executor func(ctx context.Context, item v1.Work, payload any) Outcome

// ControlPlane is where results go and pending work comes from: signed requests to the API (ControlPlaneClient).
type ControlPlane interface {
	PendingWork(ctx context.Context) ([]v1.Work, error)
	// SendResult returns ErrUnknownWork when the control plane does not know the item.
	SendResult(ctx context.Context, result v1.Result) error
}

// Config is what a Runner needs. Executors names what this Agent can run: an item of any other kind is answered
// FAILED without running.
type Config struct {
	Journal      *Journal
	Executors    map[v1.Kind]Executor
	ControlPlane ControlPlane
	// Now is the clock deadlines are read against; time.Now when nil.
	Now func() time.Time
	// RetryAfter is the first wait before a result that could not be delivered is sent again; it doubles to
	// 5 minutes. 5 seconds when zero.
	RetryAfter time.Duration
	// Every is how often the Agent asks for its pending work unasked and prunes its journal; 5 minutes when zero.
	Every time.Duration
	// Held says an item that was running when the Agent stopped is not interrupted but handed over (Outcome), so it is
	// neither run again nor failed when the Agent starts; nil holds none.
	Held func(Entry) bool
	// Restarted ends an item journalled RESTARTING once the Agent starts again, so a restart of the Server is reported
	// once, by the Agent that came back; nil leaves such items RESTARTING.
	Restarted func(Entry) Outcome
}

// Runner accepts work on agent:80, pulls it from the control plane when woken, runs one item at a time, and
// delivers each result until the control plane has it.
type Runner struct {
	config Config
	queue  chan string
	wake   chan struct{}
	send   chan struct{}
	// started holds the items this process started, so one queued twice (by Accept and by resume at once) runs once
	// even when its executor handed it over and it is still RUNNING. Only execute's goroutine reads and writes it.
	started map[string]bool
}

func NewRunner(config Config) *Runner {
	if config.Now == nil {
		config.Now = time.Now
	}
	if config.RetryAfter == 0 {
		config.RetryAfter = 5 * time.Second
	}
	if config.Every == 0 {
		config.Every = every
	}
	return &Runner{config: config, queue: make(chan string, 1024), wake: make(chan struct{}, 1),
		send: make(chan struct{}, 1), started: map[string]bool{}}
}

func kick(channel chan struct{}) {
	select {
	case channel <- struct{}{}:
	default:
	}
}

// Wake makes the Runner ask the control plane for its pending work now: after a welcome, or when POST /v1/wake
// says there is new work.
func (r *Runner) Wake() { kick(r.wake) }

// Run recovers what the journal says was under way, then runs, pulls and delivers until ctx ends.
func (r *Runner) Run(ctx context.Context) error {
	if err := r.resume(); err != nil {
		return err
	}
	ctx, stop := context.WithCancel(ctx)
	var background sync.WaitGroup
	background.Go(func() { r.deliver(ctx) })
	background.Go(func() { r.pull(ctx) })
	// Run returns once delivering and pulling stopped too, so nothing writes to the journal after it.
	defer background.Wait()
	defer stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case id := <-r.queue:
			r.execute(ctx, id)
		}
	}
}

// resume finishes what a stopped Agent left: an item that never started is queued; one that started and did not
// finish is run again when it is a desired-state document, which applying twice does not change, and answered
// FAILED otherwise, since the Agent cannot know how far it got. Old entries are pruned.
func (r *Runner) resume() error {
	if err := r.config.Journal.Prune(r.config.Now().Add(-keepEntries)); err != nil {
		slog.Warn("old work journal entries not pruned", "error", err)
	}
	for _, entry := range r.config.Journal.Entries() {
		switch {
		case entry.State == v1.ResultRestarting && r.config.Restarted != nil:
			if _, err := r.finish(entry.Work.ID, r.config.Restarted(entry)); err != nil {
				return err
			}
		case entry.State != v1.ResultRunning:
		case !entry.Started || entry.Work.Kind.Document():
			r.enqueue(entry.Work.ID)
		case r.config.Held != nil && r.config.Held(entry):
		default:
			if _, err := r.finish(entry.Work.ID, Outcome{State: v1.ResultFailed, Error: interruptedError}); err != nil {
				return err
			}
		}
	}
	kick(r.send)
	return nil
}

func (r *Runner) enqueue(id string) {
	select {
	case r.queue <- id:
	default:
		// A full queue drops the ID; the entry stays RUNNING and unstarted, and the next delivery or start queues it.
		slog.Warn("work queue is full", "workId", id)
	}
}

// Accept journals an item and answers its journalled state: RUNNING for a new item it will run, or the state of the
// first delivery for an item it has seen. An item it cannot run is journalled FAILED with the reason.
func (r *Runner) Accept(item v1.Work) (v1.Result, bool, error) {
	if !workID.MatchString(item.ID) {
		return v1.Result{}, false, fmt.Errorf("work ID %q is not a UUID", item.ID)
	}
	now := r.config.Now().UTC()
	entry := Entry{Work: item, Attempt: 1, State: v1.ResultRunning, AcceptedAt: now, UpdatedAt: now}
	reason := r.refusal(item)
	if reason == "" && !item.Kind.Document() && r.config.Journal.Damaged(item.ID) {
		reason = damagedError
	}
	if reason != "" {
		entry.State, entry.Error = v1.ResultFailed, &reason
	}
	journalled, created, err := r.config.Journal.Create(entry)
	if err != nil {
		return v1.Result{}, false, err
	}
	switch {
	case created && journalled.State == v1.ResultRunning:
		r.enqueue(item.ID)
		kick(r.send)
	case created:
		kick(r.send)
	case journalled.State == v1.ResultRunning && !journalled.Started:
		// Journalled but never started, as when the queue was full when it came: queued again, it still runs once.
		r.enqueue(item.ID)
	}
	return journalled.Result(), created, nil
}

// refusal is why the Agent will not run an item, or "".
func (r *Runner) refusal(item v1.Work) string {
	if _, err := item.DecodePayload(); err != nil {
		return err.Error()
	}
	if _, ok := r.config.Executors[item.Kind]; !ok {
		if capability := item.Kind.Capability(); capability != "" {
			return fmt.Sprintf("work kind %q needs the capability %q, which this Agent does not have", item.Kind, capability)
		}
		return fmt.Sprintf("this Agent cannot run work kind %q yet", item.Kind)
	}
	if !r.config.Now().Before(item.Deadline) {
		return lateError
	}
	return ""
}

// execute runs one queued item: it journals the attempt as started before it runs, and the outcome before it
// sends it.
func (r *Runner) execute(ctx context.Context, id string) {
	entry, ok := r.config.Journal.Get(id)
	if !ok || entry.State != v1.ResultRunning || r.started[id] {
		return
	}
	if !entry.Started && !r.config.Now().Before(entry.Work.Deadline) {
		r.mustFinish(id, Outcome{State: v1.ResultFailed, Error: lateError})
		return
	}
	payload, err := entry.Work.DecodePayload()
	executor := r.config.Executors[entry.Work.Kind]
	if err != nil || executor == nil {
		r.mustFinish(id, Outcome{State: v1.ResultFailed, Error: r.refusal(entry.Work)})
		return
	}
	if _, err := r.config.Journal.Update(id, func(entry *Entry) {
		if entry.Started {
			entry.Attempt++
		}
		entry.Started = true
		entry.UpdatedAt = r.config.Now().UTC()
	}); err != nil {
		slog.Error("work not started: its journal entry could not be written", "workId", id, "error", err)
		return
	}
	r.started[id] = true
	kick(r.send)
	outcome := run(ctx, executor, entry.Work, payload)
	if outcome.State == v1.ResultRunning {
		return
	}
	r.mustFinish(id, outcome)
	// A finished item is no longer RUNNING, which keeps it from running again.
	delete(r.started, id)
}

// Launching journals that the program a handed-over item runs is about to start, so no Agent starts it again
// (Entry.Launched). It must not start when this fails.
func (r *Runner) Launching(id string) error {
	return r.mark(id, func(entry *Entry) { entry.Launched = true })
}

// Ending journals how a handed-over item ended, before anything it left is removed. Finish sends it once that is gone,
// so the control plane never acts on an item whose containers still hold its volumes.
func (r *Runner) Ending(id string, outcome Outcome) error {
	ending := endingOf(outcome)
	return r.mark(id, func(entry *Entry) { entry.Ended = &ending })
}

// mark changes the entry of an item that runs.
func (r *Runner) mark(id string, change func(*Entry)) error {
	entry, ok := r.config.Journal.Get(id)
	if !ok {
		return fmt.Errorf("work item %s is %w", id, ErrNotJournalled)
	}
	if entry.State != v1.ResultRunning {
		return fmt.Errorf("work item %s ended: %s", id, entry.State)
	}
	_, err := r.config.Journal.Update(id, func(entry *Entry) {
		change(entry)
		entry.UpdatedAt = r.config.Now().UTC()
	})
	return err
}

// Finish ends an item an executor handed over (Outcome) with its outcome, and sends it. An item that is not RUNNING
// keeps the state it has.
func (r *Runner) Finish(id string, outcome Outcome) error {
	entry, ok := r.config.Journal.Get(id)
	if !ok {
		return fmt.Errorf("work item %s is %w", id, ErrNotJournalled)
	}
	if entry.State != v1.ResultRunning {
		return nil
	}
	if _, err := r.finish(id, outcome); err != nil {
		return err
	}
	kick(r.send)
	return nil
}

// Restarting journals an item RESTARTING in boot, the Server's boot ID, before its executor restarts the Server, and
// sends it. The item then neither runs again nor fails as interrupted: Config.Restarted ends it once the Agent starts
// again.
func (r *Runner) Restarting(id, boot string) error {
	if _, err := r.config.Journal.Update(id, func(entry *Entry) {
		entry.State = v1.ResultRestarting
		entry.Boot = boot
		entry.UpdatedAt = r.config.Now().UTC()
	}); err != nil {
		return err
	}
	kick(r.send)
	return nil
}

// Acknowledged says the control plane has the state the journal holds for an item.
func (r *Runner) Acknowledged(id string) bool {
	entry, ok := r.config.Journal.Get(id)
	return ok && entry.acknowledged()
}

// Progress journals the data of an item an executor handed over (Outcome) while it still runs, such as a task's address
// once its container started, and sends it again as a RUNNING result. An item that is not RUNNING keeps what it has.
func (r *Runner) Progress(id string, data any) error {
	encoded, err := v1.Encode(data)
	if err != nil {
		return err
	}
	entry, ok := r.config.Journal.Get(id)
	if !ok {
		return fmt.Errorf("work item %s is %w", id, ErrNotJournalled)
	}
	if bytes.Equal(entry.Data, encoded) {
		return nil
	}
	if _, err := r.config.Journal.Update(id, func(entry *Entry) {
		if entry.State != v1.ResultRunning {
			return
		}
		entry.Data = encoded
		entry.Acknowledged = ""
		entry.UpdatedAt = r.config.Now().UTC()
	}); err != nil {
		return err
	}
	kick(r.send)
	return nil
}

// run calls the executor, turning a panic into a FAILED outcome rather than a stopped Agent.
func run(ctx context.Context, executor Executor, item v1.Work, payload any) (outcome Outcome) {
	defer func() {
		if recovered := recover(); recovered != nil {
			outcome = Outcome{State: v1.ResultFailed, Error: fmt.Sprintf("the Agent failed while it ran this item: %v", recovered)}
		}
	}()
	return executor(ctx, item, payload)
}

// mustFinish ends an item that ran here. Its failure is logged too: the installer shows the Agent's last messages when
// a step waits in vain for a document the Agent could not apply.
func (r *Runner) mustFinish(id string, outcome Outcome) {
	entry, err := r.finish(id, outcome)
	if err != nil {
		slog.Error("work outcome not journalled", "workId", id, "error", err)
	}
	if outcome.State == v1.ResultFailed {
		slog.Warn("work failed", "workId", id, "kind", entry.Work.Kind, "error", head(outcome.Error, maxErrorBytes))
	}
	kick(r.send)
}

func (r *Runner) finish(id string, outcome Outcome) (Entry, error) {
	ending := endingOf(outcome)
	return r.config.Journal.Update(id, func(entry *Entry) {
		entry.State, entry.Output, entry.Error, entry.Data = ending.State, ending.Output, ending.Error, ending.Data
		entry.Ended = nil
		entry.UpdatedAt = r.config.Now().UTC()
	})
}

// endingOf encodes an outcome within a result's limits.
func endingOf(outcome Outcome) Ending {
	data := json.RawMessage("null")
	if outcome.Data != nil {
		encoded, err := v1.Encode(outcome.Data)
		if err != nil {
			outcome = Outcome{State: v1.ResultFailed, Error: err.Error()}
		} else {
			data = encoded
		}
	}
	return Ending{State: outcome.State, Output: optional(tail(outcome.Output, maxOutputBytes)),
		Error: optional(head(outcome.Error, maxErrorBytes)), Data: data}
}

// retry is when one result that could not be delivered is sent again, and the wait before the next try after that.
type retry struct {
	state string
	wait  time.Duration
	next  time.Time
}

// deliver sends every result the control plane has not acknowledged, whenever one changes. A result that could not
// be delivered waits its own time, doubling from RetryAfter to 5 minutes, which other results' changes do not cut
// short; one result the control plane cannot take never holds back the others.
func (r *Runner) deliver(ctx context.Context) {
	retries := map[string]retry{}
	for {
		now := time.Now()
		var soonest time.Time
		pending := map[string]bool{}
		for _, entry := range r.config.Journal.Entries() {
			if entry.acknowledged() || ctx.Err() != nil {
				continue
			}
			id := entry.Work.ID
			pending[id] = true
			previous, waiting := retries[id]
			waiting = waiting && previous.state == entry.stateKey()
			if waiting && now.Before(previous.next) {
				soonest = earliest(soonest, previous.next)
				continue
			}
			if r.sendOne(ctx, entry) {
				delete(retries, id)
				continue
			}
			wait := r.config.RetryAfter
			if waiting {
				wait = min(previous.wait*2, 5*time.Minute)
			}
			retries[id] = retry{state: entry.stateKey(), wait: wait, next: now.Add(wait)}
			soonest = earliest(soonest, now.Add(wait))
		}
		for id := range retries {
			if !pending[id] {
				delete(retries, id)
			}
		}
		var timer <-chan time.Time
		if !soonest.IsZero() {
			timer = time.After(time.Until(soonest))
		}
		select {
		case <-ctx.Done():
			return
		case <-r.send:
		case <-timer:
		}
	}
}

func earliest(current, candidate time.Time) time.Time {
	if current.IsZero() || candidate.Before(current) {
		return candidate
	}
	return current
}

// sendOne sends one entry's state and records that the control plane has it; false when it could not be told.
func (r *Runner) sendOne(ctx context.Context, entry Entry) bool {
	err := r.config.ControlPlane.SendResult(ctx, entry.Result())
	switch {
	case errors.Is(err, ErrUnknownWork):
		slog.Warn("the control plane does not know this work item; its result is dropped", "workId", entry.Work.ID)
	case errors.Is(err, ErrResultRefused):
		slog.Error("the control plane refuses this work item's result; it is dropped", "workId", entry.Work.ID,
			"state", entry.State, "error", err)
	case err != nil:
		slog.Warn("work result not delivered", "workId", entry.Work.ID, "state", entry.State, "error", err)
		return false
	}
	sent := entry.stateKey()
	if _, err := r.config.Journal.Update(entry.Work.ID, func(current *Entry) {
		// A newer state, or newer data of the same state (Progress), journalled meanwhile is still to be sent.
		if current.stateKey() == sent && bytes.Equal(current.Data, entry.Data) {
			current.Acknowledged = sent
		}
	}); err != nil {
		slog.Error("work result acknowledgement not journalled", "workId", entry.Work.ID, "error", err)
	}
	return true
}

// pull asks the control plane for the Server's pending work when woken, and every 5 minutes, when it also prunes the
// journal, and accepts each item. An item it already has is pending only because the control plane lacks its result,
// so that result is sent again.
func (r *Runner) pull(ctx context.Context) {
	ticker := time.NewTicker(r.config.Every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-r.wake:
		case <-ticker.C:
			if err := r.config.Journal.Prune(r.config.Now().Add(-keepEntries)); err != nil {
				slog.Warn("old work journal entries not pruned", "error", err)
			}
		}
		items, err := r.config.ControlPlane.PendingWork(ctx)
		if err != nil {
			slog.Warn("pending work not fetched", "error", err)
			continue
		}
		for _, item := range items {
			r.acceptPulled(item)
		}
	}
}

func (r *Runner) acceptPulled(item v1.Work) {
	_, created, err := r.Accept(item)
	if err != nil {
		slog.Warn("pending work item not accepted", "workId", item.ID, "error", err)
		return
	}
	if created {
		return
	}
	if _, err := r.config.Journal.Update(item.ID, func(entry *Entry) { entry.Acknowledged = "" }); err != nil {
		slog.Warn("work result not marked for sending again", "workId", item.ID, "error", err)
	}
	kick(r.send)
}

// Handler serves the control plane's requests to agent:80 through the session: POST /v1/work answers 202 with the
// item's journalled state (result.json), and POST /v1/wake makes the Agent pull its pending work.
func (r *Runner) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/work", r.serveWork)
	mux.HandleFunc("POST /v1/wake", func(response http.ResponseWriter, request *http.Request) {
		_, _ = io.Copy(io.Discard, io.LimitReader(request.Body, 1<<10))
		r.Wake()
		writeJSON(response, http.StatusAccepted, struct{}{})
	})
	mux.HandleFunc("/", func(response http.ResponseWriter, _ *http.Request) {
		writeJSON(response, http.StatusNotFound, v1.ErrorAnswer{Error: "Not found."})
	})
	return mux
}

func (r *Runner) serveWork(response http.ResponseWriter, request *http.Request) {
	body, err := io.ReadAll(io.LimitReader(request.Body, maxWorkBytes+1))
	if err != nil || len(body) > maxWorkBytes {
		writeJSON(response, http.StatusRequestEntityTooLarge, v1.ErrorAnswer{Error: "The work item is too large."})
		return
	}
	var item v1.Work
	if err := v1.Decode(body, &item); err != nil {
		writeJSON(response, http.StatusBadRequest, v1.ErrorAnswer{Error: "The work item is invalid: " + err.Error()})
		return
	}
	result, _, err := r.Accept(item)
	if err != nil {
		writeJSON(response, http.StatusBadRequest, v1.ErrorAnswer{Error: err.Error()})
		return
	}
	writeJSON(response, http.StatusAccepted, result)
}

func writeJSON(response http.ResponseWriter, status int, body any) {
	encoded, err := v1.Encode(body)
	if err != nil {
		status, encoded = http.StatusInternalServerError, []byte(`{"error":"The Agent could not answer."}`)
	}
	response.Header().Set("Content-Type", "application/json")
	response.Header().Set("Cache-Control", "no-store")
	response.WriteHeader(status)
	_, _ = response.Write(encoded)
}

func optional(text string) *string {
	if text == "" {
		return nil
	}
	return &text
}

// tail keeps the last limit bytes of text, where a command reports what failed, cut at a character.
func tail(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	text = text[len(text)-limit:]
	for len(text) > 0 && !utf8.RuneStart(text[0]) {
		text = text[1:]
	}
	return text
}

// head keeps the first limit bytes of text, cut at a character.
func head(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	text = text[:limit]
	for len(text) > 0 && !utf8.ValidString(text) {
		text = text[:len(text)-1]
	}
	return text
}
