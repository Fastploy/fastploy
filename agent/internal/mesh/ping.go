package mesh

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"net"
	"net/netip"
	"time"

	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv4"
)

// Ping sends one ICMP echo request to address and waits up to timeout for its answer, through a raw socket (the Agent
// runs as root). Over the mesh, routing sends it through wg0. Each ping has its own identifier, so pings at once
// never take each other's answers.
func Ping(ctx context.Context, address netip.Addr, timeout time.Duration) (time.Duration, error) {
	connection, err := icmp.ListenPacket("ip4:icmp", "0.0.0.0")
	if err != nil {
		return 0, err
	}
	defer connection.Close()
	deadline := time.Now().Add(timeout)
	if contextDeadline, ok := ctx.Deadline(); ok && contextDeadline.Before(deadline) {
		deadline = contextDeadline
	}
	if err := connection.SetDeadline(deadline); err != nil {
		return 0, err
	}
	identifier := make([]byte, 4)
	if _, err := rand.Read(identifier); err != nil {
		return 0, err
	}
	id, sequence := int(binary.BigEndian.Uint16(identifier)), int(binary.BigEndian.Uint16(identifier[2:]))
	request, err := (&icmp.Message{Type: ipv4.ICMPTypeEcho, Body: &icmp.Echo{ID: id, Seq: sequence,
		Data: []byte("fastploy-mesh")}}).Marshal(nil)
	if err != nil {
		return 0, err
	}
	sent := time.Now()
	if _, err := connection.WriteTo(request, &net.IPAddr{IP: address.AsSlice()}); err != nil {
		return 0, err
	}
	buffer := make([]byte, 1500)
	for {
		count, from, err := connection.ReadFrom(buffer)
		if err != nil {
			return 0, err
		}
		if source, ok := from.(*net.IPAddr); !ok || !source.IP.Equal(address.AsSlice()) {
			continue
		}
		message, err := icmp.ParseMessage(1, buffer[:count])
		if err != nil || message.Type != ipv4.ICMPTypeEchoReply {
			continue
		}
		if echo, ok := message.Body.(*icmp.Echo); ok && echo.ID == id && echo.Seq == sequence {
			return time.Since(sent), nil
		}
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
	}
}
