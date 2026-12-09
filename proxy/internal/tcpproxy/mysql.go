package tcpproxy

import (
	"encoding/binary"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"time"

	"github.com/fastploy/fastploy/proxy/internal/middleware"
)

// MySQL and MariaDB accept plain connections on the port that also offers TLS, and their protocol starts with the
// server's greeting, so no proxy can route or terminate it by name. The gate relays the greeting, reads the client's
// first packet, and passes the connection on only when that packet asks for TLS. The server then does TLS with the
// certificate it holds (written into its container by the Agent); the proxy never sees a password or a query. A
// client that answers in plain text gets MySQL's own error 3159, and its login goes nowhere.

const (
	clientProtocol41 = 0x0200
	clientSSL        = 0x0800
	// secureTransportRequired is ER_SECURE_TRANSPORT_REQUIRED, MySQL's error for a plain connection it refuses.
	secureTransportRequired = 3159
	// maxFirstPacket bounds the greeting and the client's first packet: a 32-byte TLS request, or a login of a few
	// hundred bytes.
	maxFirstPacket = 64 << 10
)

// PlainRefused is what a MySQL client that did not ask for TLS reads.
const PlainRefused = "This database accepts TLS connections only. Connect with ssl-mode=REQUIRED."

// gate serves a connection on a MySQL port: an address the route does not allow reaches nothing, not even the
// greeting.
func (p *Proxy) gate(current *port, chosen *route, conn net.Conn) {
	remote, _ := netip.ParseAddrPort(conn.RemoteAddr().String())
	if !middleware.Allowed(chosen.allowed, remote.Addr()) {
		slog.Debug("MySQL connection refused", "port", current.number, "remote", remote.String(), "error", ErrNotAllowed)
		return
	}
	backend, err := p.dial(chosen)
	if err != nil {
		return
	}
	defer p.release(backend)
	_ = backend.SetDeadline(time.Now().Add(handshakeTimeout))
	if err := relayUntilTLS(backend, conn); err != nil {
		slog.Debug("MySQL connection refused", "port", current.number, "remote", remote.String(), "error", err)
		return
	}
	_ = backend.SetDeadline(time.Time{})
	_ = conn.SetDeadline(time.Time{})
	p.pass(current, chosen, conn, conn, backend)
}

// relayUntilTLS passes the server's greeting to the client and the client's answer to the server when it asks for
// TLS; any other answer gets error 3159 and goes nowhere.
func relayUntilTLS(server, client net.Conn) error {
	greeting, err := readPacket(server)
	if err != nil {
		return fmt.Errorf("the greeting: %w", err)
	}
	if _, err := client.Write(greeting); err != nil {
		return err
	}
	if isErrorPacket(greeting) {
		return fmt.Errorf("the server answered with an error")
	}
	first, err := readPacket(client)
	if err != nil {
		return fmt.Errorf("the client's first packet: %w", err)
	}
	capabilities := capabilitiesOf(first)
	if capabilities&clientSSL == 0 {
		_, _ = client.Write(errorPacket(first[3]+1, capabilities&clientProtocol41 != 0))
		return fmt.Errorf("the client did not ask for TLS")
	}
	_, err = server.Write(first)
	return err
}

// readPacket reads one protocol packet: a 3-byte little-endian length, a sequence number, the payload.
func readPacket(r io.Reader) ([]byte, error) {
	header := make([]byte, 4)
	if _, err := io.ReadFull(r, header); err != nil {
		return nil, err
	}
	length := int(header[0]) | int(header[1])<<8 | int(header[2])<<16
	if length > maxFirstPacket {
		return nil, fmt.Errorf("a packet of %d bytes", length)
	}
	packet := make([]byte, 4+length)
	copy(packet, header)
	if _, err := io.ReadFull(r, packet[4:]); err != nil {
		return nil, err
	}
	return packet, nil
}

// capabilitiesOf reads the client's capability flags; the TLS flag is in their first two bytes.
func capabilitiesOf(packet []byte) uint16 {
	if len(packet) < 6 {
		return 0
	}
	return binary.LittleEndian.Uint16(packet[4:6])
}

func isErrorPacket(packet []byte) bool {
	return len(packet) > 4 && packet[4] == 0xff
}

// errorPacket is error 3159 with PlainRefused, and the SQL state for clients of protocol 4.1.
func errorPacket(sequence byte, protocol41 bool) []byte {
	payload := []byte{0xff, 0, 0}
	binary.LittleEndian.PutUint16(payload[1:], secureTransportRequired)
	if protocol41 {
		payload = append(payload, "#HY000"...)
	}
	payload = append(payload, PlainRefused...)
	packet := []byte{byte(len(payload)), byte(len(payload) >> 8), byte(len(payload) >> 16), sequence}
	return append(packet, payload...)
}
