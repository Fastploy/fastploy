package runtime

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sync"
	"syscall"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
)

// fakeRuntime is a containerd in memory: containers with labels, tasks that run until the test exits them or a signal
// ends them, and a record of every call.
type fakeRuntime struct {
	mu         sync.Mutex
	containers map[string]*fakeContainer
	images     map[string]bool
	calls      []string
	pullErr    error
	// failPulls are the images whose pull fails.
	failPulls map[string]bool
	// onPull runs as an image is pulled.
	onPull  func()
	nextPID int
	// ignore lists the signals a task ignores, as a process without a handler for SIGTERM would not.
	ignore map[syscall.Signal]bool
	exec   func(id string, process ExecProcess) (Process, error)
	// lists counts List calls: each is one pass of the reconciler.
	lists int
	// waits is what Wait answers when set, such as an exit that came before anything waited.
	waits chan Exit
	// addresses counts the addresses the container network gave.
	addresses int
}

type fakeContainer struct {
	create    Create
	labels    map[string]string
	task      TaskState
	pid       int
	exit      *Exit
	exits     []chan Exit
	startedAt time.Time
}

func newFakeRuntime() *fakeRuntime {
	return &fakeRuntime{containers: map[string]*fakeContainer{}, images: map[string]bool{}, nextPID: 100,
		ignore: map[syscall.Signal]bool{}}
}

func (f *fakeRuntime) record(format string, args ...any) {
	f.calls = append(f.calls, fmt.Sprintf(format, args...))
}

func (f *fakeRuntime) called() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.calls)
}

func (f *fakeRuntime) count(call string) int {
	n := 0
	for _, c := range f.called() {
		if c == call {
			n++
		}
	}
	return n
}

func (f *fakeRuntime) Healthy(context.Context) error { return nil }

func (f *fakeRuntime) CheckPrivilegeDrop(context.Context, string) error { return nil }

func (f *fakeRuntime) Pull(_ context.Context, image string, credential *v1.RegistryCredential) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record("pull %s", image)
	if credential != nil {
		f.record("credential %s %s", credential.Host, credential.Username)
	}
	if f.onPull != nil {
		f.onPull()
	}
	if f.pullErr != nil {
		return f.pullErr
	}
	if f.failPulls[image] {
		return fmt.Errorf("%s: not found", image)
	}
	f.images[image] = true
	return nil
}

func (f *fakeRuntime) List(context.Context) ([]Container, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lists++
	var out []Container
	for _, id := range slices.Sorted(maps.Keys(f.containers)) {
		c := f.containers[id]
		out = append(out, Container{ID: id, Labels: maps.Clone(c.labels), Task: c.task, PID: c.pid, Exit: c.exit,
			StartedAt: c.startedAt})
	}
	return out, nil
}

func (f *fakeRuntime) Create(_ context.Context, create Create) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record("create %s", create.ID)
	if _, ok := f.containers[create.ID]; ok {
		return errors.New("the container exists")
	}
	f.containers[create.ID] = &fakeContainer{create: create, labels: maps.Clone(create.Labels), task: TaskNone}
	return nil
}

// Start gives the task an address as the container network does: the one its label names, or the next of 10.42.0.0/23.
func (f *fakeRuntime) Start(_ context.Context, id string, attached func(string) error) (Started, error) {
	address, err := f.attach(id)
	if err != nil {
		return Started{}, err
	}
	if attached != nil {
		if err := attached(address); err != nil {
			return Started{}, err
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record("start %s", id)
	c, ok := f.containers[id]
	if !ok {
		return Started{}, ErrNotFound
	}
	f.nextPID++
	c.task, c.pid, c.exit = TaskRunning, f.nextPID, nil
	return Started{PID: c.pid, Address: address}, nil
}

func (f *fakeRuntime) attach(id string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.containers[id]
	if !ok {
		return "", ErrNotFound
	}
	if network := c.labels[LabelNetwork]; c.labels[LabelAddress] == "" && network != NetworkHost && network != NetworkJoined {
		f.addresses++
		c.labels[LabelAddress] = fmt.Sprintf("10.42.0.%d", 2+f.addresses)
	}
	return c.labels[LabelAddress], nil
}

func (f *fakeRuntime) Wait(_ context.Context, id string) (<-chan Exit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.containers[id]
	if !ok || c.task != TaskRunning {
		return nil, ErrNotFound
	}
	if f.waits != nil {
		return f.waits, nil
	}
	exits := make(chan Exit, 1)
	c.exits = append(c.exits, exits)
	return exits, nil
}

// reboot leaves every container without its task, as containerd finds them once the Server started again.
func (f *fakeRuntime) reboot() {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.containers {
		c.task, c.pid, c.exit = TaskNone, 0, nil
	}
}

// exitTask ends a running task as if its process exited with code.
func (f *fakeRuntime) exitTask(id string, code int, oom bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.exitLocked(id, code, oom)
}

func (f *fakeRuntime) exitLocked(id string, code int, oom bool) {
	c, ok := f.containers[id]
	if !ok || c.task != TaskRunning {
		return
	}
	exit := Exit{Code: code, At: time.Now(), OOMKilled: oom}
	c.task, c.pid, c.exit = TaskStopped, 0, &exit
	for _, waiter := range c.exits {
		waiter <- exit
	}
	c.exits = nil
}

func (f *fakeRuntime) Signal(_ context.Context, id string, signal syscall.Signal) error {
	if signal == ImageStopSignal {
		signal = syscall.SIGTERM
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.record("signal %s %s", id, signalNameOf(signal))
	c, ok := f.containers[id]
	if !ok || c.task != TaskRunning {
		return ErrNotFound
	}
	if signal == syscall.SIGKILL || !f.ignore[signal] {
		f.exitLocked(id, 128+int(signal), false)
	}
	return nil
}

func signalNameOf(signal syscall.Signal) string {
	if name := signalName(128 + int(signal)); name != nil {
		return *name
	}
	return fmt.Sprint(int(signal))
}

func (f *fakeRuntime) Remove(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.containers[id]; !ok {
		return nil
	}
	f.record("remove %s", id)
	f.exitLocked(id, 137, false)
	delete(f.containers, id)
	return nil
}

func (f *fakeRuntime) Exec(_ context.Context, id string, process ExecProcess) (Process, error) {
	f.mu.Lock()
	run := f.exec
	c, ok := f.containers[id]
	running := ok && c.task == TaskRunning
	f.mu.Unlock()
	if !running {
		return nil, ErrNotFound
	}
	if run == nil {
		return nil, errors.New("exec is not scripted")
	}
	return run(id, process)
}

// adopt puts a container a previous Agent left.
func (f *fakeRuntime) adopt(id string, labels map[string]string, task TaskState) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextPID++
	c := &fakeContainer{labels: labels, task: task}
	if task == TaskRunning {
		c.pid = f.nextPID
	}
	if task == TaskStopped {
		c.exit = &Exit{Code: 1, At: time.Now()}
	}
	f.containers[id] = c
}

func (f *fakeRuntime) container(id string) (fakeContainer, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, ok := f.containers[id]
	if !ok {
		return fakeContainer{}, false
	}
	// A copy of the labels too: Start writes them under the lock while a test reads its copy.
	copied := *c
	copied.labels = maps.Clone(c.labels)
	return copied, true
}

// fakeProcess is an exec'd process the test scripts.
type fakeProcess struct {
	code    int
	oom     bool
	done    chan struct{}
	resized chan [2]int
	closed  chan struct{}
}

func (p *fakeProcess) Wait(ctx context.Context) (int, error) {
	select {
	case <-p.done:
		return p.code, nil
	case <-ctx.Done():
		return -1, ctx.Err()
	}
}

func (p *fakeProcess) Resize(_ context.Context, columns, rows int) error {
	select {
	case p.resized <- [2]int{columns, rows}:
	default:
	}
	return nil
}

func (p *fakeProcess) CloseStdin(context.Context) error {
	select {
	case <-p.closed:
	default:
		close(p.closed)
	}
	return nil
}

func (p *fakeProcess) Kill(context.Context) error { return nil }

func (p *fakeProcess) OOMKilled() bool { return p.oom }

// passes waits until the reconciler compared the runtime with its document n more times.
func (f *fakeRuntime) passes(t *testing.T, n int) {
	t.Helper()
	f.mu.Lock()
	target := f.lists + n
	f.mu.Unlock()
	eventually(t, fmt.Sprintf("%d more passes", n), func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.lists >= target
	})
}
