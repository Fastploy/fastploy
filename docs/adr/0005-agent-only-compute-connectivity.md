# Agent-only Compute connectivity

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): the Agent no longer proxies a Kubernetes API.
The control plane reaches each Server's Agent through the gateway for the runtime's documents and streams, and the k3s
tokens are gone.

Fastploy-managed Compute connects through a Compute-local Agent. The Agent opens an outbound WSS tunnel to the control plane over the same public HTTPS origin users already allow. Fastploy does not connect directly to port 6443 and does not use persistent SSH.

The control plane stores a SHA-256/HMAC credential hash and non-secret connection metadata only. The Agent authenticates every tunnel, injects a short-lived projected Kubernetes service-account token locally, validates the local Kubernetes CA, and strips caller-supplied forwarding and authorization headers. The k3s join tokens stay in a Compute-local Secret and may cross the tunnel only transiently while answering a one-time Add Server command; they are never persisted by the control plane.

A Worker Server joins with the k3s agent token, which k3s accepts only from agents, never from a joining server. Only a Control Server receives the k3s server token, together with the agent token that every Control Server must run with. The control plane decides the role from the purpose of the one-time setup code and checks the type of each returned token, so an installer cannot ask for the server token. The agent token is not rotated when a Worker Server is forgotten: a forgotten Worker whose host someone still controls as root keeps the token and could rejoin, but only as a Worker. On a MANAGED network, its private-network access is revoked separately.

A dedicated gateway owns public Agent WebSockets and a loopback-only Kubernetes proxy. Existing Kubernetes services depend on `ComputeClientFactory`, which targets this proxy through the `ComputeTransport` boundary. Registration tokens are single-use and expire after one hour. Tunnel sessions are time-bounded so revocation is enforced on reconnect. Scale-out of the hosted control plane requires Agent-gateway session affinity or remotedialer peer routing; a single gateway replica is the supported deployment topology until that routing is configured.

Compute network policy exposes workload HTTP/HTTPS publicly when requested. Kubernetes API, registry, kubelet, datastore, and overlay ports accept private-network peers only. The control plane requires no inbound Compute firewall rule.
