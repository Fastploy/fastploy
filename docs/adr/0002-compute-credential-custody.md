# Compute credential custody

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): there is no k3s and no join token. Servers
enroll with their own keys (ADR 0031), and nothing on a Compute holds a cluster credential.

Application credentials remain versioned ciphertext under the operator-managed encryption key. Compute access is different: Fastploy stores only a prefixed SHA-256 hash of each Agent credential (`src/server/compute/credential-hash.utils.ts`), never the credential itself. Kubernetes API credentials, CA material, and the k3s server and agent join tokens are stored inside the Compute, not in Fastploy's database. Registration and Server-join tokens are one-time, short-lived, and stored only as hashes.

The join tokens are not out of the control plane's reach, though. When a new Server presents a valid one-time setup code, the control plane asks the Compute's Agent through its tunnel for `/_fastploy/join-config` (`agent/internal/agent/proxy.go`, called from `computeService.getNodeJoinConfig`) and relays the answer to that Server. With `role=server`, for a Control Server, the answer carries the k3s server join token along with the registry's pull credential ([ADR 0026](0026-registry-credentials.md)); with `role=worker` it carries the agent token, which cannot join as a server. Fastploy does not store the answer, but a compromised control plane that holds a Compute's tunnel can fetch the k3s server join token and join a server of its own to that cluster.
