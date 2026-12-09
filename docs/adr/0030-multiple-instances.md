# ADR 0030: Several API and worker instances, and several Agent gateways

Status: Deferred. It starts when Fastploy has a second control-plane host, or when one worker can no longer hold every
Compute's watches.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): there are no Kubernetes watches, so no watch
leases and nothing resumes from a `resourceVersion`: Agents push sequenced reports that any API instance applies under
a per-Server cursor.

## Context

[ADR 0028](0028-api-server-and-spa.md) makes the API stateless and gives all background work to one active worker,
chosen by a PostgreSQL advisory lock. That is enough on one 4 vCPU host. Replicas on the same host add memory and
connections without adding availability. The failure that actually happened, losing the host, is answered by
backups and a restore.

## Decision, when it starts

- **API instances:** more of them, behind the gateway, with no code change. The gateway gains a list of upstreams.
- **Jobs and schedules:** move to **pg-boss 12** on PostgreSQL.
  - Each schedule is de-duplicated across instances. Second-precision schedules need `precision: 'second'`.
  - Each queue has an explicit policy, such as `singleton` or `stately` keyed by App or Compute.
  - The in-process queues become those policies.
- **Watches:** a `WatchLease` row per Compute, holding an owner, a fencing token and an expiry.
  - Workers claim expired leases with `FOR UPDATE SKIP LOCKED`.
  - A worker stops a watch the moment its renewal fails.
  - Writes are fenced or idempotent.
  - A watch resumes from its `resourceVersion`.
- **Agent gateways:** several instances, joined through **remotedialer's peering** ([ADR 0005](0005-agent-only-compute-connectivity.md)
  names it). Cloudflare Tunnel replicas give no affinity, so a request for a Compute reaches any gateway, and that
  gateway forwards it to the peer that holds the Compute's tunnel.
- **Deploys:**
  - migrations are expand/contract, so old and new versions run together;
  - Socket.IO and SSE connections drain on shutdown;
  - readiness checks gate traffic.

## What ADR 0031's protocol must already provide

The Agent protocol freezes once the owner's Servers run on it, so it carries now what several gateways will need:

- sessions identified by the Server's key, accepted by any gateway;
- remotedialer as the transport, whose peering forwards to the gateway holding a session;
- work, results and artifacts carrying their own IDs and safe to deliver twice;
- watches that resume from a `resourceVersion` on any gateway.

## Sources

- pg-boss: https://pgboss.io/
- pg-boss scheduling: https://pgboss.io/api/scheduling
- remotedialer: https://github.com/rancher/remotedialer
- Cloudflare Tunnel replicas: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/deploy-tunnels/deploy-cloudflared-replicas/
