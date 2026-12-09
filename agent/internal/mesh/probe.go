package mesh

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
)

const (
	// ProbeGroup is the NFLOG group the firewall logs the outside probe's datagram to (agent/internal/firewall).
	ProbeGroup = 5182
	// probeMagic starts the probe's datagram, and a 16-byte nonce follows it.
	probeMagic  = "FPPROBE1"
	nonceLength = 16
	udpProtocol = 17
)

// ProbeNonce reads the outside probe's nonce from a logged packet, an IPv4 or IPv6 datagram as the network layer saw
// it: UDP to ListenPort, starting with FPPROBE1 and the nonce, which it answers in unpadded base64url, as the mesh
// report carries it. Anything else, the firewall's match notwithstanding, is not a probe.
func ProbeNonce(packet []byte) (string, bool) {
	payload, ok := udpPayload(packet)
	if !ok || len(payload) < len(probeMagic)+nonceLength || !bytes.HasPrefix(payload, []byte(probeMagic)) {
		return "", false
	}
	nonce := payload[len(probeMagic) : len(probeMagic)+nonceLength]
	return base64.RawURLEncoding.EncodeToString(nonce), true
}

// udpPayload is the payload of a UDP datagram to ListenPort, without IPv6 extension headers, which the probe never
// sends.
func udpPayload(packet []byte) ([]byte, bool) {
	if len(packet) < 1 {
		return nil, false
	}
	var header int
	switch packet[0] >> 4 {
	case 4:
		header = int(packet[0]&0x0f) * 4
		if header < 20 || len(packet) < header || packet[9] != udpProtocol {
			return nil, false
		}
	case 6:
		header = 40
		if len(packet) < header || packet[6] != udpProtocol {
			return nil, false
		}
	default:
		return nil, false
	}
	udp := packet[header:]
	if len(udp) < 8 || binary.BigEndian.Uint16(udp[2:4]) != ListenPort {
		return nil, false
	}
	return udp[8:], true
}
