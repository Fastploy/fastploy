package volumes

import (
	"bytes"
	"context"
	"encoding/base64"
	"net"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/volumes/blocks"
	"github.com/fastploy/fastploy/agent/internal/volumes/image"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	sendWorkID    = "0a1b2c3d-0050-4000-8000-000000000051"
	receiveWorkID = "0a1b2c3d-0050-4000-8000-000000000052"
)

// copyServer is one side of a copy over loopback: its volumes are bytes in memory, its sealed values plain base64.
type copyServer struct {
	copies   *Copies
	volumes  map[string][]byte
	outcomes chan work.Outcome
}

func newCopyServer(t *testing.T) *copyServer {
	t.Helper()
	server := &copyServer{volumes: map[string][]byte{}, outcomes: make(chan work.Outcome, 4)}
	var dialer net.Dialer
	server.copies = &Copies{
		Images:  server,
		Open:    func(sealed []byte) ([]byte, error) { return sealed, nil },
		Address: func() (string, error) { return "127.0.0.1", nil },
		Listen:  net.Listen,
		Dial:    dialer.DialContext,
		Finish: func(_ string, outcome work.Outcome) error {
			server.outcomes <- outcome
			return nil
		},
		Wait: 3 * time.Second, Retry: 20 * time.Millisecond,
	}
	return server
}

func (s *copyServer) Send(ctx context.Context, request v1.VolumesCopy, sender *blocks.Sender) (blocks.Summary, error) {
	content := s.volumes[request.Volume]
	if err := sender.Round(ctx, 0, bytes.NewReader(content), int64(len(content)),
		[]image.Range{{Offset: 0, Length: int64(len(content))}}, true); err != nil {
		return blocks.Summary{}, err
	}
	return sender.End(ctx)
}

func (s *copyServer) Receive(_ context.Context, request v1.VolumesCopy) (blocks.Target, func() error, func() error,
	error) {
	target := &memoryVolume{content: make([]byte, 1<<20)}
	done := func() error { return nil }
	return target, func() error { s.volumes[request.Volume] = target.content; return nil }, done, nil
}

// memoryVolume is a received volume in memory.
type memoryVolume struct{ content []byte }

func (m *memoryVolume) ReadAt(data []byte, offset int64) (int, error) {
	return copy(data, m.content[offset:]), nil
}
func (m *memoryVolume) WriteAt(data []byte, offset int64) (int, error) {
	return copy(m.content[offset:], data), nil
}
func (m *memoryVolume) Written() ([]image.Range, error) { return nil, nil }
func (m *memoryVolume) Punch(int64, int64) error        { return nil }
func (m *memoryVolume) Sync() error                     { return nil }
func (m *memoryVolume) Begin(int, int64) error          { return nil }
func (m *memoryVolume) Confirm(int) error               { return nil }
func (m *memoryVolume) Wanted() error                   { return nil }

func (s *copyServer) start(t *testing.T, id string, request v1.VolumesCopy) {
	t.Helper()
	outcome := s.copies.Execute(t.Context(), v1.Work{ID: id, Kind: v1.KindVolumesCopy}, &request)
	if outcome.State != v1.ResultRunning {
		t.Fatalf("%s was not handed over: %+v", request.Direction, outcome)
	}
}

func (s *copyServer) outcome(t *testing.T) work.Outcome {
	t.Helper()
	select {
	case outcome := <-s.outcomes:
		return outcome
	case <-time.After(10 * time.Second):
		t.Fatal("the copy never ended")
		return work.Outcome{}
	}
}

func sealed(token string) string { return base64.StdEncoding.EncodeToString([]byte(token)) }

// freePort is a loopback port nothing listens on.
func freePort(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	return strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
}

func copyRequests(port, sendToken, receiveToken string) (send, receive v1.VolumesCopy) {
	send = v1.VolumesCopy{Copy: "copy-1", Stage: v1.CopyWhole, Volume: "vol-source", Direction: v1.CopySend, Peer: "server-2",
		PeerAddress: "127.0.0.1:" + port, SealedToken: sealed(sendToken), SizeBytes: 1 << 30}
	receive = v1.VolumesCopy{Copy: "copy-1", Stage: v1.CopyWhole, Volume: "vol-target", Direction: v1.CopyReceive, Peer: "server-1",
		PeerAddress: "127.0.0.1:" + port, SealedToken: sealed(receiveToken), SizeBytes: 1 << 30}
	return send, receive
}

func sourceVolume(server *copyServer) {
	server.volumes["vol-source"] = bytes.Repeat([]byte("row|"), 50_000)
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// A copy over loopback, the receiver started first or last: both sides end SUCCEEDED with one digest, and the
// receiver's volume holds the sender's bytes.
func TestAVolumeCopiesWithOneDigestOnBothSides(t *testing.T) {
	for _, receiverFirst := range []bool{true, false} {
		sender, receiver := newCopyServer(t), newCopyServer(t)
		sourceVolume(sender)
		send, receive := copyRequests(freePort(t), "one-time-token", "one-time-token")
		if receiverFirst {
			receiver.start(t, receiveWorkID, receive)
			sender.start(t, sendWorkID, send)
		} else {
			sender.start(t, sendWorkID, send)
			receiver.start(t, receiveWorkID, receive)
		}
		sent, received := sender.outcome(t), receiver.outcome(t)
		if sent.State != v1.ResultSucceeded || received.State != v1.ResultSucceeded {
			t.Fatalf("sent %+v, received %+v", sent, received)
		}
		sentData, receivedData := sent.Data.(*v1.VolumesCopyResult), received.Data.(*v1.VolumesCopyResult)
		if *sentData != *receivedData || len(sentData.SHA256) != 64 || sentData.Rounds != 1 ||
			sentData.Bytes != 200_000 {
			t.Fatalf("sent %+v, received %+v", sentData, receivedData)
		}
		if !bytes.HasPrefix(receiver.volumes["vol-target"], sender.volumes["vol-source"]) {
			t.Fatal("the copy holds other bytes")
		}
	}
}

// A sender with another token is never taken: it gives up, and the receiver, which no sender reached, fails too.
// Neither wrote anything.
func TestACopyNeedsTheTokenBothWereSealed(t *testing.T) {
	sender, receiver := newCopyServer(t), newCopyServer(t)
	sourceVolume(sender)
	receiver.copies.Wait, sender.copies.Wait = 500*time.Millisecond, 300*time.Millisecond
	send, receive := copyRequests(freePort(t), "a-guessed-token", "one-time-token")
	receiver.start(t, receiveWorkID, receive)
	sender.start(t, sendWorkID, send)
	sent, received := sender.outcome(t), receiver.outcome(t)
	if sent.State != v1.ResultFailed || !strings.Contains(sent.Error, "did not take the copy") {
		t.Fatalf("sent %+v", sent)
	}
	if received.State != v1.ResultFailed || !strings.Contains(received.Error, "no sender reached") {
		t.Fatalf("received %+v", received)
	}
	if len(receiver.volumes) != 0 {
		t.Fatal("the receiver wrote a volume")
	}
}

// The receiver takes a connection only from its peer's address: one from elsewhere with the right token is closed
// unanswered.
func TestACopyIsTakenOnlyFromItsPeer(t *testing.T) {
	receiver := newCopyServer(t)
	receiver.copies.Wait = 500 * time.Millisecond
	port := freePort(t)
	_, receive := copyRequests(port, "", "one-time-token")
	receive.PeerAddress = "10.192.37.9:" + port
	receiver.start(t, receiveWorkID, receive)
	var connection net.Conn
	var err error
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); {
		if connection, err = net.Dial("tcp", "127.0.0.1:"+port); err == nil {
			break
		}
		<-time.After(10 * time.Millisecond)
	}
	if err != nil {
		t.Fatal(err)
	}
	defer connection.Close()
	must(t, connection.SetDeadline(time.Now().Add(3*time.Second)))
	if line, err := writeAndRead(connection, []byte("one-time-token\n")); err == nil || line == accepted {
		t.Fatalf("taken from 127.0.0.1: %q, %v", line, err)
	}
	if received := receiver.outcome(t); received.State != v1.ResultFailed {
		t.Fatalf("received %+v", received)
	}
}

// An item whose token does not open, whose peer address is not IPv4, or whose direction is unknown fails at once.
func TestACopyItemThatCannotRunFailsAtOnce(t *testing.T) {
	server := newCopyServer(t)
	server.copies.Open = func(sealed []byte) ([]byte, error) {
		if string(sealed) == "sealed elsewhere" {
			return nil, os.ErrPermission
		}
		return sealed, nil
	}
	send, _ := copyRequests("9850", "one-time-token", "")
	cases := map[string]func(*v1.VolumesCopy){
		"cannot be opened":  func(r *v1.VolumesCopy) { r.SealedToken = sealed("sealed elsewhere") },
		"not base64":        func(r *v1.VolumesCopy) { r.SealedToken = "%%" },
		"not one line":      func(r *v1.VolumesCopy) { r.SealedToken = sealed("two\nlines") },
		"not an IPv4":       func(r *v1.VolumesCopy) { r.PeerAddress = "[::1]:9850" },
		"none of live":      func(r *v1.VolumesCopy) { r.Stage = "sooner or later" },
		"neither send nor ": func(r *v1.VolumesCopy) { r.Direction = "sideways" },
	}
	for want, change := range cases {
		request := send
		change(&request)
		outcome := server.copies.Execute(t.Context(), v1.Work{ID: sendWorkID}, &request)
		if outcome.State != v1.ResultFailed || !strings.Contains(outcome.Error, want) {
			t.Errorf("%s: %+v", want, outcome)
		}
	}
}

// A receiver that goes away mid-copy (its Agent killed) resets the connection: the sender fails, and says why once,
// not again for the compressor it closes after the failed write.
func TestASenderWhoseReceiverWentAwaySaysWhyOnce(t *testing.T) {
	sender := newCopyServer(t)
	noise := make([]byte, 32<<20)
	for i := range noise {
		noise[i] = byte(i*7919 ^ i>>8)
	}
	sender.volumes["vol-source"] = noise
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	must(t, err)
	defer listener.Close()
	go func() {
		connection, err := listener.Accept()
		if err != nil {
			return
		}
		if _, err := readLine(connection); err != nil {
			return
		}
		_, _ = connection.Write([]byte(accepted + "\n"))
		_, _ = connection.Read(make([]byte, 4096))
		_ = connection.(*net.TCPConn).SetLinger(0)
		_ = connection.Close()
	}()
	send, _ := copyRequests(strconv.Itoa(listener.Addr().(*net.TCPAddr).Port), "one-time-token", "")
	sender.start(t, sendWorkID, send)
	outcome := sender.outcome(t)
	if outcome.State != v1.ResultFailed || strings.Contains(outcome.Error, "\n") {
		t.Fatalf("the sender ended %s: %q", outcome.State, outcome.Error)
	}
}

func TestALiveCopyEndsOnceAnotherRoundWouldLeaveNoLess(t *testing.T) {
	for _, test := range []struct {
		name           string
		number         int
		previous, last int64
		ends           bool
	}{
		{"little left", 3, 1 << 30, smallRound, true},
		{"much left after the comparing", 3, 10 << 20, 1 << 30, false},
		{"shrinking", 4, 1 << 30, 500 << 20, false},
		{"written as fast as it is sent", 5, 1 << 30, 1 << 30, true},
		{"still shrinking, but long enough", maxLiveRounds, 1 << 30, 500 << 20, true},
	} {
		if got := lastLiveRound(test.number, test.previous, test.last); got != test.ends {
			t.Errorf("%s: ends=%v", test.name, got)
		}
	}
}
