package main

import (
	"errors"
	"testing"
)

// The /proc/net/route of a container on a Compose network whose gateway is 172.30.85.1.
const routes = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" +
	"eth0\t00000000\t01551EAC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n" +
	"eth0\t00551EAC\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n"

func readRoutes() ([]byte, error) { return []byte(routes), nil }

func TestTrustedProxiesAreCIDRsOrTheGatewayRefusesToStart(t *testing.T) {
	trusted, err := trustedProxies(" 172.16.0.0/12, 127.0.0.1/8 ,", readRoutes)
	if err != nil || len(trusted) != 2 || trusted[1].String() != "127.0.0.0/8" {
		t.Fatalf("trusted %v: %v", trusted, err)
	}
	if _, err := trustedProxies("172.16.0.0/12,cloudflared", readRoutes); err == nil {
		t.Fatal("a name was taken for a CIDR")
	}
	if trusted, err := trustedProxies("", readRoutes); err != nil || len(trusted) != 0 {
		t.Fatalf("none: %v %v", trusted, err)
	}
}

// cloudflared reaches the gateway through Docker's published port, so its connections come from the container's
// default gateway: `default-gateway` trusts exactly that address, whatever subnet Docker gave the network.
func TestDefaultGatewayTrustsOnlyTheContainersGateway(t *testing.T) {
	trusted, err := trustedProxies("default-gateway,127.0.0.1/32", readRoutes)
	if err != nil || len(trusted) != 2 || trusted[0].String() != "172.30.85.1/32" || trusted[1].String() != "127.0.0.1/32" {
		t.Fatalf("trusted %v: %v", trusted, err)
	}
	if _, err := trustedProxies("default-gateway", func() ([]byte, error) { return nil, errors.New("no proc") }); err == nil {
		t.Fatal("a gateway it could not read was trusted")
	}
}
