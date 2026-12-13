package v1

import (
	"strings"
	"testing"
)

// releasedProxyRoute is ProxyRoute as Agents released before proxy.stopped decode it.
type releasedProxyRoute struct {
	ID                string           `json:"id"`
	App               string           `json:"app"`
	Host              string           `json:"host"`
	PathPrefix        string           `json:"pathPrefix"`
	ThroughCloudflare bool             `json:"throughCloudflare"`
	Targets           []ProxyTarget    `json:"targets"`
	HealthCheck       ProxyHealthCheck `json:"healthCheck"`
	Traffic           ProxyTraffic     `json:"traffic"`
	Protection        *ProxyProtection `json:"protection"`
}

const runningRoute = `{"id":"r1","app":"app-1","host":"web.c1.fastploy.app","pathPrefix":"/","throughCloudflare":false,` +
	`"targets":[{"address":"10.42.6.12:3000","server":"s1"}],` +
	`"healthCheck":{"path":null,"port":null,"intervalSeconds":1,"timeoutSeconds":5},` +
	`"traffic":{"allowedAddresses":[],"limit":null,"securityHeaders":false},"protection":null}`

// A running App's route carries no stopped key, so an Agent released before it and this one both decode it; only an
// Agent that names proxy.stopped is ever sent the key.
func TestProxyRouteStoppedIsOptional(t *testing.T) {
	var released releasedProxyRoute
	if err := Decode([]byte(runningRoute), &released); err != nil {
		t.Fatalf("a released Agent refuses a running App's route: %v", err)
	}
	var route ProxyRoute
	if err := Decode([]byte(runningRoute), &route); err != nil || route.Stopped {
		t.Fatalf("refuses a route without stopped: %v %+v", err, route)
	}

	stopped := strings.Replace(runningRoute, `"throughCloudflare":false,`, `"throughCloudflare":false,"stopped":true,`, 1)
	if err := Decode([]byte(stopped), &route); err != nil || !route.Stopped {
		t.Fatalf("a stopped route: %v %+v", err, route)
	}
	// Why the control plane sends it only to an Agent that names proxy.stopped.
	if err := Decode([]byte(stopped), &released); err == nil {
		t.Fatal("a released Agent took a key it does not know")
	}
}
