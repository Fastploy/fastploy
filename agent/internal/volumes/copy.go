package volumes

import (
	"bufio"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/archive"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
	"github.com/fastploy/fastploy/agent/internal/work"
)

// CopyDirectory is where a volume copy mounts the volume it sends or receives: outside the staging directory, whose
// mounts no container binds the runtime unmounts.
const CopyDirectory = "/run/fastploy/volume-copies"

const (
	// copyWait is how long a receiver waits for its sender, and a sender keeps trying to reach its receiver.
	copyWait = 10 * time.Minute
	// copyRetry is the pause between a sender's attempts.
	copyRetry = 2 * time.Second
	// handshakeWait bounds the token's line and the receiver's acceptance of it.
	handshakeWait = 15 * time.Second
	// answerWait bounds the receiver's answer once the stream ended: it unmounts the volume, which writes it out.
	answerWait = 30 * time.Minute
	// maxCopy bounds a copy, as the control plane's wait for it.
	maxCopy = 24 * time.Hour
	// maxTokenLine bounds the line a sender opens with.
	maxTokenLine = 256
	accepted     = "ok"
)

// CopyMount mounts a copy's volume: the sender's read-only while nothing else mounts it, the receiver's made at least
// sizeBytes large and mounted read-write, refused unless empty. release unmounts it.
type CopyMount func(ctx context.Context, volume string, sizeBytes int64, receive bool) (root string,
	release func() error, err error)

// Copies runs volumes.copy: a volume's files streamed between two Servers over wg0 as tar with their manifest,
// compressed with zstd, after a one-time token both were sealed. The receiver listens on its wg0 address at the port
// the control plane named and takes one connection from its peer's address with the token; the sender keeps trying to
// reach it until it does. The receiver checks every file against the manifest and writes the volume out, then answers
// the sender with the manifest's digest; both report it, so the control plane sees one manifest on both sides. Each
// copy hands its item over and finishes it when it ended; an Agent that stops meanwhile answers it as interrupted.
type Copies struct {
	Mount CopyMount
	// Open opens a value sealed to this Server.
	Open func(sealed []byte) ([]byte, error)
	// Address is this Server's address on wg0.
	Address func() (string, error)
	Listen  func(network, address string) (net.Listener, error)
	Dial    func(ctx context.Context, network, address string) (net.Conn, error)
	// Finish ends a handed-over item (work.Runner.Finish).
	Finish func(id string, outcome work.Outcome) error
	// Wait and Retry are copyWait and copyRetry when zero.
	Wait, Retry time.Duration

	mu        sync.Mutex
	listeners map[string]*copyListener
}

// SystemCopies is the running Server's: its volumes on the volume filesystem, reached over wg0.
func SystemCopies(images *Images, open func([]byte) ([]byte, error)) *Copies {
	var dialer net.Dialer
	return &Copies{Mount: images.CopyMount, Open: open, Address: wg0Address, Listen: net.Listen,
		Dial: dialer.DialContext}
}

// Execute is the volumes.copy executor: it checks the item, then runs the copy in the background, handing the item
// over.
func (c *Copies) Execute(ctx context.Context, item v1.Work, payload any) work.Outcome {
	request := *payload.(*v1.VolumesCopy)
	token, err := c.token(request.SealedToken)
	if err != nil {
		return work.Failed(err)
	}
	host, port, err := net.SplitHostPort(request.PeerAddress)
	if err != nil || net.ParseIP(host).To4() == nil {
		return work.Failed(fmt.Errorf("the peer address %q is not an IPv4 address and port", request.PeerAddress))
	}
	run := c.send
	switch request.Direction {
	case v1.CopySend:
	case v1.CopyReceive:
		run = func(ctx context.Context, request v1.VolumesCopy, token []byte) (archive.Summary, error) {
			return c.receive(ctx, request, token, host, port)
		}
	default:
		return work.Failed(fmt.Errorf("the direction %q is neither send nor receive", request.Direction))
	}
	go func() {
		// The copy outlives the call, not the Agent: ctx is the Agent's work's.
		copyCtx, cancel := context.WithTimeout(ctx, maxCopy)
		defer cancel()
		summary, err := run(copyCtx, request, token)
		outcome := work.Outcome{State: v1.ResultSucceeded, Data: copyResult(summary)}
		if err != nil {
			outcome = work.Failed(fmt.Errorf("%s volume %s: %w", request.Direction, request.Volume, err))
		}
		if c.Finish == nil {
			return
		}
		if err := c.Finish(item.ID, outcome); err != nil {
			slog.Error("a volume copy's outcome was not journalled", "work", item.ID, "error", err)
		}
	}()
	return work.Outcome{State: v1.ResultRunning}
}

func copyResult(summary archive.Summary) *v1.VolumesCopyResult {
	return &v1.VolumesCopyResult{ManifestSHA256: summary.Manifest, Files: summary.Files,
		Directories: summary.Directories, Links: summary.Links, Bytes: summary.Bytes}
}

func (c *Copies) token(sealed string) ([]byte, error) {
	raw, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil {
		return nil, fmt.Errorf("the copy's token is not base64: %w", err)
	}
	token, err := c.Open(raw)
	if err != nil {
		return nil, fmt.Errorf("the copy's token cannot be opened: %w", err)
	}
	if len(token) == 0 || len(token) > maxTokenLine-1 || strings.ContainsAny(string(token), "\r\n") {
		return nil, errors.New("the copy's token is not one line")
	}
	return token, nil
}

func (c *Copies) wait() time.Duration  { return valueOr(c.Wait, copyWait) }
func (c *Copies) retry() time.Duration { return valueOr(c.Retry, copyRetry) }

func valueOr(value, otherwise time.Duration) time.Duration {
	if value > 0 {
		return value
	}
	return otherwise
}

// copyAnswer is the receiver's last line: the digest of the manifest it wrote, or why it did not.
type copyAnswer struct {
	Manifest string `json:"manifestSha256,omitempty"`
	Error    string `json:"error,omitempty"`
}

// send streams the volume's files to the receiver once it took the token, and succeeds only when the receiver
// answered the same manifest.
func (c *Copies) send(ctx context.Context, request v1.VolumesCopy, token []byte) (archive.Summary, error) {
	root, release, err := c.Mount(ctx, request.Volume, request.SizeBytes, false)
	if err != nil {
		return archive.Summary{}, err
	}
	summary, err := c.sendFrom(ctx, root, request, token)
	return summary, errors.Join(err, release())
}

func (c *Copies) sendFrom(ctx context.Context, root string, request v1.VolumesCopy, token []byte) (archive.Summary,
	error) {
	connection, err := c.reach(ctx, request.PeerAddress, token)
	if err != nil {
		return archive.Summary{}, err
	}
	defer connection.Close()
	stop := context.AfterFunc(ctx, func() { _ = connection.Close() })
	defer stop()
	compressed, err := zstd.NewWriter(connection)
	if err != nil {
		return archive.Summary{}, err
	}
	summary, err := archive.Write(ctx, root, compressed)
	// After a failed write, Close returns that write's error again: it is told once.
	if closeErr := compressed.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return archive.Summary{}, err
	}
	if half, ok := connection.(interface{ CloseWrite() error }); ok {
		if err := half.CloseWrite(); err != nil {
			return archive.Summary{}, err
		}
	}
	_ = connection.SetReadDeadline(time.Now().Add(answerWait))
	var answer copyAnswer
	if err := json.NewDecoder(io.LimitReader(connection, 4096)).Decode(&answer); err != nil {
		return archive.Summary{}, fmt.Errorf("%s did not confirm the copy: %w", request.Peer, err)
	}
	if answer.Error != "" {
		return archive.Summary{}, fmt.Errorf("%s refused the copy: %s", request.Peer, answer.Error)
	}
	if answer.Manifest != summary.Manifest {
		return archive.Summary{}, fmt.Errorf("%s wrote manifest %s, not %s", request.Peer, answer.Manifest,
			summary.Manifest)
	}
	return summary, nil
}

// reach connects to the receiver and has it take the token, trying again while it does not listen or does not know
// the token yet, until copyWait passed.
func (c *Copies) reach(ctx context.Context, address string, token []byte) (net.Conn, error) {
	deadline := time.Now().Add(c.wait())
	for {
		connection, err := c.handshake(ctx, address, token)
		if err == nil {
			return connection, nil
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("the receiver at %s did not take the copy: %w", address, err)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(c.retry()):
		}
	}
}

func (c *Copies) handshake(ctx context.Context, address string, token []byte) (net.Conn, error) {
	dialCtx, cancel := context.WithTimeout(ctx, handshakeWait)
	defer cancel()
	connection, err := c.Dial(dialCtx, "tcp", address)
	if err != nil {
		return nil, err
	}
	_ = connection.SetDeadline(time.Now().Add(handshakeWait))
	line, err := writeAndRead(connection, append(append([]byte{}, token...), '\n'))
	if err != nil || line != accepted {
		_ = connection.Close()
		return nil, errors.Join(errors.New("the token was not taken"), err)
	}
	_ = connection.SetDeadline(time.Time{})
	return connection, nil
}

func writeAndRead(connection net.Conn, line []byte) (string, error) {
	if _, err := connection.Write(line); err != nil {
		return "", err
	}
	return readLine(connection)
}

// readLine reads one line a byte at a time, so nothing after it is read: the stream follows the token.
func readLine(reader io.Reader) (string, error) {
	var line []byte
	one := make([]byte, 1)
	for len(line) < maxTokenLine {
		if _, err := io.ReadFull(reader, one); err != nil {
			return "", err
		}
		if one[0] == '\n' {
			return string(line), nil
		}
		line = append(line, one[0])
	}
	return "", errors.New("the line is too long")
}

// receive makes and mounts the volume, waits for its sender, writes the files and checks each against the manifest,
// unmounts the volume, which writes it out, and answers the sender.
func (c *Copies) receive(ctx context.Context, request v1.VolumesCopy, token []byte, peer, port string) (
	archive.Summary, error) {
	root, release, err := c.Mount(ctx, request.Volume, request.SizeBytes, true)
	if err != nil {
		return archive.Summary{}, err
	}
	address, err := c.Address()
	if err != nil {
		return archive.Summary{}, errors.Join(err, release())
	}
	connection, err := c.accept(ctx, net.JoinHostPort(address, port), peer, token)
	if err != nil {
		return archive.Summary{}, errors.Join(err, release())
	}
	defer connection.Close()
	stop := context.AfterFunc(ctx, func() { _ = connection.Close() })
	defer stop()
	summary, err := extract(ctx, connection, root)
	err = errors.Join(err, release())
	answer := copyAnswer{Manifest: summary.Manifest}
	if err != nil {
		answer = copyAnswer{Error: err.Error()}
	}
	encoded, _ := json.Marshal(answer)
	if _, writeErr := connection.Write(append(encoded, '\n')); writeErr != nil && err == nil {
		err = fmt.Errorf("the sender did not hear the answer: %w", writeErr)
	}
	if err != nil {
		return archive.Summary{}, err
	}
	return summary, nil
}

func extract(ctx context.Context, connection net.Conn, root string) (archive.Summary, error) {
	decompressed, err := zstd.NewReader(bufio.NewReader(connection))
	if err != nil {
		return archive.Summary{}, err
	}
	defer decompressed.Close()
	return archive.Extract(ctx, decompressed, root)
}

// accept waits on the listener at address for a connection from peer with the token.
func (c *Copies) accept(ctx context.Context, address, peer string, token []byte) (net.Conn, error) {
	expected := &copyExpected{peer: peer, token: token, connection: make(chan net.Conn, 1)}
	listener, err := c.expect(address, expected)
	if err != nil {
		return nil, err
	}
	defer func() {
		c.forget(address, listener, expected)
		// A connection admitted as the wait ended goes unused.
		select {
		case late := <-expected.connection:
			_ = late.Close()
		default:
		}
	}()
	select {
	case connection := <-expected.connection:
		return connection, nil
	case <-time.After(c.wait()):
		return nil, fmt.Errorf("no sender reached %s from %s within %s", address, peer, c.wait())
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// copyListener takes connections at one address for the copies that expect one.
type copyListener struct {
	listener net.Listener
	expected map[*copyExpected]bool
}

// copyExpected is a receiver waiting for its sender.
type copyExpected struct {
	peer       string
	token      []byte
	connection chan net.Conn
}

// expect registers a receiver with the listener at address, opening it for the first.
func (c *Copies) expect(address string, expected *copyExpected) (*copyListener, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.listeners == nil {
		c.listeners = map[string]*copyListener{}
	}
	listening := c.listeners[address]
	if listening == nil {
		listener, err := c.Listen("tcp", address)
		if err != nil {
			return nil, fmt.Errorf("listening for the copy at %s: %w", address, err)
		}
		listening = &copyListener{listener: listener, expected: map[*copyExpected]bool{}}
		c.listeners[address] = listening
		go c.serve(listening)
	}
	listening.expected[expected] = true
	return listening, nil
}

// forget drops a receiver, closing the listener after the last.
func (c *Copies) forget(address string, listening *copyListener, expected *copyExpected) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(listening.expected, expected)
	if len(listening.expected) == 0 && c.listeners[address] == listening {
		delete(c.listeners, address)
		_ = listening.listener.Close()
	}
}

func (c *Copies) serve(listening *copyListener) {
	for {
		connection, err := listening.listener.Accept()
		if err != nil {
			return
		}
		go c.admit(listening, connection)
	}
}

// admit hands a connection to the receiver whose peer it comes from and whose token it opens with; any other is
// closed unanswered.
func (c *Copies) admit(listening *copyListener, connection net.Conn) {
	_ = connection.SetDeadline(time.Now().Add(handshakeWait))
	line, err := readLine(connection)
	host, _, _ := net.SplitHostPort(connection.RemoteAddr().String())
	expected := c.claim(listening, host, []byte(line))
	if err != nil || expected == nil {
		slog.Warn("a volume copy connection was refused", "from", connection.RemoteAddr().String())
		_ = connection.Close()
		return
	}
	if _, err := connection.Write([]byte(accepted + "\n")); err != nil {
		_ = connection.Close()
		return
	}
	_ = connection.SetDeadline(time.Time{})
	expected.connection <- connection
}

// claim takes the receiver a connection's address and token match, once.
func (c *Copies) claim(listening *copyListener, host string, token []byte) *copyExpected {
	c.mu.Lock()
	defer c.mu.Unlock()
	for expected := range listening.expected {
		if expected.peer == host && subtle.ConstantTimeCompare(expected.token, token) == 1 {
			delete(listening.expected, expected)
			return expected
		}
	}
	return nil
}

func wg0Address() (string, error) {
	link, err := net.InterfaceByName("wg0")
	if err != nil {
		return "", err
	}
	addresses, err := link.Addrs()
	if err != nil {
		return "", err
	}
	for _, address := range addresses {
		if network, ok := address.(*net.IPNet); ok && network.IP.To4() != nil {
			return network.IP.String(), nil
		}
	}
	return "", errors.New("wg0 has no IPv4 address")
}

// CopyMount mounts a copy's volume on the volume filesystem (Copies.Mount), below CopyDirectory: the sender's
// read-only, refused while anything else mounts it (its App has not stopped); the receiver's made first, refused
// unless empty, as a new volume always is.
func (i *Images) CopyMount(ctx context.Context, volume string, sizeBytes int64, receive bool) (string, func() error,
	error) {
	store, err := i.Store(ctx)
	if err != nil {
		return "", nil, err
	}
	if receive {
		_, err := store.CreateVolume(ctx, volume, image.Size{Required: sizeBytes}, image.Source{}, image.Format{})
		i.Changed()
		if err != nil {
			return "", nil, err
		}
	}
	directory := valueOrText(i.Copies, CopyDirectory)
	root, err := store.MountAt(ctx, directory, volume, !receive)
	if err != nil {
		return "", nil, err
	}
	release := func() error { return i.releaseCopy(context.WithoutCancel(ctx), store, directory, volume) }
	if receive {
		if err := mustBeEmpty(root); err != nil {
			return "", nil, errors.Join(err, release())
		}
	}
	return root, release, nil
}

// releaseCopy unmounts a copy's volume. A storage report follows soon, since the control plane sends no delete of an
// image the last one lists mounted: the new volume of a copy that failed goes as soon as the copy let go of it.
func (i *Images) releaseCopy(ctx context.Context, store *image.Store, directory, volume string) error {
	if err := store.UnmountAt(ctx, directory, volume); err != nil {
		return err
	}
	i.Changed()
	return nil
}

func valueOrText(value, otherwise string) string {
	if value != "" {
		return value
	}
	return otherwise
}

// mustBeEmpty refuses a received volume that already holds files, as one an earlier copy wrote into.
func mustBeEmpty(root string) error {
	entries, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	if len(entries) > 0 {
		return fmt.Errorf("the volume already holds %s", entries[0].Name())
	}
	return nil
}

// unmountCopies unmounts what copies left mounted when an earlier Agent stopped during them: nothing reads or writes
// them once it restarted, and a mounted volume cannot be deleted.
func unmountCopies(ctx context.Context, store *image.Store, directory string) {
	entries, err := os.ReadDir(directory)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if err := store.UnmountAt(ctx, directory, entry.Name()); err != nil {
			slog.Warn("a copy's volume stays mounted", "volume", entry.Name(), "error", err)
		}
	}
}
