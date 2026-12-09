package volumes

import (
	"bytes"
	"context"
	"encoding/base64"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	v1 "github.com/fastploy/fastploy/agent/internal/proto/v1"
	"github.com/fastploy/fastploy/agent/internal/work"
)

const (
	sendWorkID    = "0a1b2c3d-0050-4000-8000-000000000051"
	receiveWorkID = "0a1b2c3d-0050-4000-8000-000000000052"
)

// copyServer is one side of a copy over loopback: its volumes are directories, its sealed values plain base64.
type copyServer struct {
	copies   *Copies
	volumes  string
	outcomes chan work.Outcome
}

func newCopyServer(t *testing.T) *copyServer {
	t.Helper()
	server := &copyServer{volumes: t.TempDir(), outcomes: make(chan work.Outcome, 4)}
	var dialer net.Dialer
	server.copies = &Copies{
		Mount: func(_ context.Context, volume string, _ int64, receive bool) (string, func() error, error) {
			root := filepath.Join(server.volumes, volume)
			if receive {
				if err := os.Mkdir(root, 0o755); err != nil {
					return "", nil, err
				}
			}
			return root, func() error { return nil }, nil
		},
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
	send = v1.VolumesCopy{Volume: "vol-source", Direction: v1.CopySend, Peer: "server-2",
		PeerAddress: "127.0.0.1:" + port, SealedToken: sealed(sendToken), SizeBytes: 1 << 30}
	receive = v1.VolumesCopy{Volume: "vol-target", Direction: v1.CopyReceive, Peer: "server-1",
		PeerAddress: "127.0.0.1:" + port, SealedToken: sealed(receiveToken), SizeBytes: 1 << 30}
	return send, receive
}

func sourceVolume(t *testing.T, server *copyServer) {
	t.Helper()
	root := filepath.Join(server.volumes, "vol-source")
	must(t, os.MkdirAll(filepath.Join(root, "db"), 0o750))
	must(t, os.WriteFile(filepath.Join(root, "db", "app.sqlite"), bytes.Repeat([]byte("row|"), 50_000), 0o640))
	must(t, os.Symlink("db/app.sqlite", filepath.Join(root, "current")))
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// A copy over loopback, the receiver started first or last: both sides end SUCCEEDED with one manifest, and the
// receiver's volume holds the sender's files.
func TestAVolumeCopiesWithOneManifestOnBothSides(t *testing.T) {
	for _, receiverFirst := range []bool{true, false} {
		sender, receiver := newCopyServer(t), newCopyServer(t)
		sourceVolume(t, sender)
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
		if *sentData != *receivedData || len(sentData.ManifestSHA256) != 64 || sentData.Files != 1 ||
			sentData.Directories != 2 || sentData.Links != 1 || sentData.Bytes != 200_000 {
			t.Fatalf("sent %+v, received %+v", sentData, receivedData)
		}
		copied, err := os.ReadFile(filepath.Join(receiver.volumes, "vol-target", "db", "app.sqlite"))
		if err != nil || len(copied) != 200_000 {
			t.Fatalf("the copy holds %d bytes, %v", len(copied), err)
		}
	}
}

// A sender with another token is never taken: it gives up, and the receiver, which no sender reached, fails too.
// Neither wrote anything.
func TestACopyNeedsTheTokenBothWereSealed(t *testing.T) {
	sender, receiver := newCopyServer(t), newCopyServer(t)
	sourceVolume(t, sender)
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
	if entries, _ := os.ReadDir(filepath.Join(receiver.volumes, "vol-target")); len(entries) != 0 {
		t.Fatalf("the receiver wrote %v", entries)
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
	root := filepath.Join(sender.volumes, "vol-source")
	must(t, os.MkdirAll(root, 0o750))
	noise := make([]byte, 32<<20)
	for i := range noise {
		noise[i] = byte(i*7919 ^ i>>8)
	}
	must(t, os.WriteFile(filepath.Join(root, "big"), noise, 0o640))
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
