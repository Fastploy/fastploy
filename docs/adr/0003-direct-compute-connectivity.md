# Direct Compute connectivity for the first release

Superseded by [ADR 0005](0005-agent-only-compute-connectivity.md).

The first hosted release connects directly to each Compute's routable Kubernetes API and requires explicit firewall access from Fastploy and joining Servers. Flannel WireGuard encrypts pod-overlay traffic but does not provide NAT traversal; reverse tunnels remain deferred so the initial implementation stays small, portable, and operationally explicit.
