# ADR 0034: Fastploy's own runtime: the control plane schedules, the Agent runs the containers, no Kubernetes

Status: Accepted, revision 2, 2026-12-04: the owner's answers are recorded under "Decisions". Amended 2026-12-08:
"Server leases" (below "Decisions"). Built: Kubernetes is gone. The guarantees users rely on, and how each is tested,
are in [docs/runtime-ux-invariants.md](../runtime-ux-invariants.md).

The owner decided on 2026-12-04, and these points are not reopened here:

- Kubernetes goes completely: k3s, etcd, Traefik, cert-manager, kube-router, CoreDNS, Longhorn, the CSI driver, the
  planned CloudNativePG and mariadb-operator, and the Agent's Kubernetes proxy. No shim and no leftover stays.
- Fastploy builds its own runtime in Go by extending the existing Agent, under strict linters (golangci-lint with
  errcheck, exhaustive and staticcheck; nilaway; `-race`).
- The control plane's PostgreSQL is the only source of truth. There is no etcd.
- The Agent runs containers through containerd and keeps running its last desired state while the control plane is
  away. The worker schedules and orchestrates. The network is the `wg0` mesh with nftables. The proxy is a fork of
  kamal-proxy.
- The owner's production Apps, on the wiped Servers of `internal-compute`, stay down until the migration is complete: every
  feature today's dashboard, REST API and CLI offer works on the runtime, Kubernetes is removed entirely (code,
  dependencies, tests, the CI job, docs and terms), the docs are clean and consistent, and every test is green. Only
  then are they restored. No part of the work is shipped half done or shown to users as unavailable.
- Product language follows Vercel's closely and keeps Fastploy's own terms, such as Compute and Server. The user
  experience does not change because the engine changes, and users never see Kubernetes concepts.
- CI stays on the self-hosted runners. (Superseded on 2026-12-09: the repository went public, and every job now runs
  on GitHub-hosted runners; see [Runners](../release-workflow.md#runners).)

Supersedes the parts of [ADR 0031](0031-compute-layer.md) that depend on Kubernetes and amends the ADRs listed under
"Superseded and amended ADRs", ADR 0028 and ADR 0032 among them.

## Context

Fastploy has no external users. The only Compute, `internal-compute`, was wiped on 2026-11-25 to serve as the test bed for
ADR 0031, and its products are offline until a new engine runs them. Generation 1 (the old Server Agent, the
in-cluster Compute Agent, Netmaker, Longhorn) runs nowhere. Protocol 1 of the Agent freezes only once the owner's
Servers run it, so it can still change in place.

ADR 0031 kept k3s and made it fit Servers that customers own and that sit behind NAT. Building it showed what that
costs.

- **Two sources of truth.** Desired state lives in PostgreSQL (`App`, `AppDeployment`, `desiredState`) and again in
  etcd as Kubernetes objects. The control plane writes a Deployment and then infers what k3s did: about 1,000 lines
  (`rollout.utils.ts`, `replica-problem.utils.ts` at 630 lines, `confirmComplete` in `deployment.service.ts`) classify
  Pods, Events and kubelet quirks such as stalled container runtimes, clock skew between Server and control plane,
  and conditions naming the wrong ReplicaSet. Six watches per Compute resume from `resourceVersion` and relist on
  410 (`compute-watch-registry.service.ts`, 581 lines). Cancelled rollouts, crashes after acceptance and port
  mismatches each needed recorded k3s frames to pin down (17 recordings, 2.4 MB).
- **etcd quorum on customer Servers over NAT.** High availability needs three Control Servers with direct paths
  between them, a round trip of at most 50 ms and a WAL fsync p99 of at most 10 ms. Two-Server Computes needed survivor
  promotion from an etcd snapshot, the k3s server token sealed on every Server, a token escrow under a recovery key the
  customer downloads, and fencing by three signals. A customer's two VPSes behind home routers can meet none of the
  quorum rules, and the Compute page would have to explain why.
- **Weight.** Each Compute runs k3s, etcd, Traefik, cert-manager, CoreDNS, kube-router, metrics-server and
  system-upgrade-controller, and ADR 0031 adds a CSI driver with five sidecars, the snapshot controller and its CRDs,
  and two database operators. Small Servers give a large share of their memory to the platform, and every component
  has its own upgrade path.
- **CI cost.** The k3s jobs take about 34% of CI minutes and are the long pole of every pull request: 21 integration
  specs and 5 helpers run against a k3s Testcontainer on the self-hosted runners.
- **Coupling.** 89 non-test files import `@kubernetes/client-node`, with about 326 typed-client calls (core 177, batch
  51, apps 44, customObjects 27, network 14). Builds, backups, deployments, jobs, metrics, domains and the terminal
  each reach Kubernetes directly or through `K3sApiAdapter`, and the Agent proxies the Kubernetes API (AG5, #387).

The control plane is being rebuilt at the same time. [ADR 0028](0028-api-server-and-spa.md) moves it to one API
(`apiRoute` contracts in `src/shared`, handlers in `src/api`), a worker process of its own, and a Vite single-page
dashboard, with one cut that deletes Next.js. Its worker process is done; its API foundations are mostly done; no
dashboard area has converted yet. ADR 0028 planned to convert Compute, Servers, databases, volumes and backups "as
they are" and to let ADR 0031 rebuild them after the cut, which would have written those areas twice.

Most of what the Agent already does is engine-free: identity and enrollment, the session, the work journal, signed
self-update, the installer, the firewall table, the `wg0` mesh and the volume filesystem. About 3,000 of its 12,900
production lines are Kubernetes-shaped. The backup engine (`backup-runner`) takes a JSON spec and prints a JSON result;
only its TypeScript wrapper starts Kubernetes Jobs.

## Decision

### The shape

The control plane owns desired state and decides; each Server's Agent owns its host and executes. Nothing on a
Server holds a second copy of the truth except the Agent's last received documents, which it keeps running.

| Part | Where | Owns |
| --- | --- | --- |
| Runtime domain | `src/server/runtime/` | the runtime specs built from Apps and Deployments, placement, the per-Server documents, the rollout state machine and its verdicts, tasks, network and proxy plans, and `runtime-client.ts`, the only caller of the Agent's streams |
| Worker controllers | `src/worker/jobs/runtime-reconciler.service.ts` and its siblings | rollouts, scheduled jobs, the build queue, the failure detector, drains, autoscaling, certificate renewal; each a loop over PostgreSQL rows, woken by `NOTIFY` and a fallback tick |
| API | `src/api/agent/v1/` | accepts the Agents' signed reports into PostgreSQL; any API instance can ([ADR 0030](0030-multiple-instances.md)) |
| Agent runtime | `agent/internal/runtime/` | containerd (its own instance, namespace `fastploy`), images, probes, restarts, logs, exec, stats, the event journal, tasks and builds |
| Agent network | `agent/internal/netstack/` | the container network on each Server, the resolver, private addresses, isolation in the Agent's nftables table |
| Agent volumes | `agent/internal/volumes/` | the volume filesystem of ADR 0031 and every volume and snapshot operation, as work kinds |
| `fastploy-proxy` | `proxy/`, its own Go module in a `go.work` with `agent/` | HTTP and TLS ingress on Web traffic Servers: a fork of kamal-proxy ("The proxy" below) |
| `fastploy-init` | `agent/cmd/fastploy-init` | a static entrypoint that reads a container's variables from tmpfs and execs the image's own entrypoint |
| Gateway | `agent/internal/gateway` | one session per Server, as today, without its Kubernetes route; the API and worker reach a Server through it |

Every domain (`deployments`, `builds`, `jobs`, `stacks`, `backups`, `apps`, `domains`) calls `src/server/runtime`,
never the gateway directly. "Kubernetes only through the adapter" becomes "the runtime only through
`runtime-client.ts`".

### One program with ADR 0028

The runtime and ADR 0028's rebuild are one program, finished
before the owner's Apps return.

- The runtime's control-plane code is framework-free from its first line: services in `src/server/runtime`,
  controllers in `src/worker` on ADR 0028's signals, leader lock and heartbeat, and the Agent's routes as Web-standard
  handlers in `src/api` with contracts in `src/shared`. Nothing of it is ported at the cut.
- The dashboard areas that sit on Kubernetes today (Apps and Deployments, Compute and Servers, Domains, Backups,
  Monitoring, parts of Security and the operator console) convert to `/api/app` once, directly on the runtime's
  services and straight to their approved ADR 0032 screens. Their Kubernetes-backed Server Actions are never ported.
- The cut comes after every area has converted, then the rest of the Kubernetes sweep, the docs and the product
  language, then the restore.

### Desired state and the protocol

Protocol 1 stays protocol 1 and stays unfrozen until the owner's Servers run it; its Kubernetes kinds are deleted in
place.

- **Documents**, revisioned per Server and delivered through the existing `AgentWork` ledger like `mesh.config`:
  - `workloads.desired`: every Replica the Server should hold, with its runtime spec (image by digest, command,
    mounts, ports, probes, resources, security, stop signal and grace) and its desired state;
  - `net.config`: the Compute's container subnets, private address table, endpoints and isolation sets;
  - `proxy.config`: on Web traffic Servers, the routes, targets, certificates by hash and traffic rules.

  The Agent persists each document and keeps applying the last one while the control plane is unreachable. It
  reports the revision it applied, and a rollout never acts on a revision a Server has not applied.
- **Operations** in the same ledger, each journalled so a re-delivery runs once: `task.run` and `task.cancel`
  (pre-deploy steps, commands, scheduled job runs, backups, restores, imports), `build.run` and `build.cancel`,
  `volume.create`, `volume.resize`, `volume.snapshot`, `volume.clone`, `volume.delete`, the existing `volumes.copy`,
  `image.prune` and `registry.gc`.
- **One report, `report.runtime`**, pushed by the Agent as signed HTTPS. It carries an epoch and a sequence number
  from a journal on disk: container, task, image-pull and Server events, coalesced per container within 250 ms. The
  API applies a batch only when its first sequence follows the stored one; a gap or an unknown epoch answers 409 and
  the Agent sends a full snapshot, which marks missing Replicas lost. A heartbeat every 15 s carries the epoch, the
  sequence, a digest of the Agent's state and the applied document revisions; a digest that differs from the
  database's asks for a snapshot.
- **Sealed artifacts**, fetched by hash: certificates, each Deployment's variables and file mounts, and registry
  credentials, sealed to the Server's X25519 key. A Server that joins gets those of every Deployment that still runs in
  its Compute, so it can take any App without a redeploy. TLS ends at Cloudflare, so neither Cloudflare nor the gateway sees
  them in plain text.
- **Streams** through the gateway's existing `/server/{serverId}/agent/{path}` route:
  `agent:80/v1/runtime/containers/{id}/{exec,logs,forward,archive}`, `agent:80/v1/runtime/stats` and an allowlist of
  `agent:80/v1/system/registry/*`.
- **Capabilities** added: `workloads`, `tasks`, `builds`, `net`, `proxy`, `runtime.streams`. Removed: `k8s.proxy`,
  `k3s.manage`, the kinds `k3s.*` and `cluster.*`, `facts.k3s`, `report.escrow` and `agent:80/v1/k8s/*`.

Go structs and Zod schemas are checked against the same JSON fixtures in both suites, as today.

### State in PostgreSQL

- `RuntimeSpec`, one per `AppDeployment`, encrypted, with a `specHash`. An image is always resolved to a digest at
  deploy.
- `Replica`: its App, Deployment, Server, stable short ID, desired state (`RUN`, `DRAIN`, `STOP`) and observed state
  (phase, restarts, last exit with code, signal and OOM, ready since, address). The ID labels logs, the terminal and
  events; it replaces the pod name.
- `Rollout`: state, strategy, progress deadline, last progress, failed stage and detail.
- `AppEvent`: Replica and placement events, kept 7 days; it replaces Kubernetes Events.
- `ServerEventCursor`: the epoch, sequence and digest per Server.
- Server columns: roles (Apps, Builds, Web traffic), `schedulable`, the container subnet.
- `PrivateAddress` (a stable virtual address per App and Stack alias), `Certificate`, `VolumeSnapshot`, and volume
  columns for the Server and handle.
- Tasks, builds and backups refer to their `AgentWork` item; the `kubernetes*` columns go.

### The Agent runs containers

- **containerd 2.x, runc and the shim come from the signed bundle**, run as `fastploy-containerd.service` with its own
  root and socket (`/var/lib/fastploy/containerd`, `/run/fastploy/containerd.sock`), so a distribution's containerd or
  Docker never collides with it. Shims outlive the Agent: an Agent crash or update restarts no container, and the
  Agent re-adopts its containers by label when it starts.
- **Limits and security as today's Pods:** `cpu.max` and `memory.max` from the limits, `cpu.weight` from the
  reservation, `pids.max`, containerd's default capabilities without `NET_RAW`, `no_new_privs`, the default seccomp
  profile, the container's own cgroup read-only on `/sys/fs/cgroup` in a cgroup namespace, the user and group from the
  App. User namespaces are adopted once the spike in the plan passes.
- **Restarts as the kubelet's:** 10 s doubling to 300 s, reset after 10 minutes running, so "keeps restarting" stays
  true. Crash output is the last 4 KiB of the container's log; OOM comes from the cgroup's `oom_kill` count.
- **Probes run on the Agent:** startup and readiness, HTTP and TCP from the host to the container's address, command
  probes through containerd. Availability is measured on the Agent's monotonic clock, so clock skew no longer matters.
  The listening ports come from the container's `/proc/<pid>/net/tcp`, so a wrong port is named even for distroless
  images.
- **Variables never lie on a Server's disk in plain text.** The Agent keeps each sealed bundle on disk as it arrived
  (sealed to the Server's key), so a reboot with the control plane away still starts every App, and opens it into
  tmpfs when a container starts. `fastploy-init` reads it, expands `$(NAME)` references in the command and arguments
  as the kubelet does (the Redis and PostgreSQL templates rely on it), and execs the image's entrypoint. Every exec'd
  process (the terminal, `postgres-exec`, command health checks) receives the variables in its process spec at exec
  time, which containerd keeps under `/run` and in memory only. Values are not placed in the container's OCI spec,
  because containerd stores that spec on disk.
- **Logs:** a per-container JSON-lines file with the timestamp and stream, rotated at 10 MiB × 3, with the previous run
  kept, served by the logs stream with follow, tail, since and previous.
- **Stats:** cgroup v2 per container, the veth's counters and `statfs` of each volume, in the shape ADR 0027's sampler
  already reads.

### The worker schedules and orchestrates

- **Placement** is a pure function over Servers and Replicas: role and capacity filters (reservations, with a floor
  for Apps without one), volume pinning, spread across Servers, then least allocated, with a stable tie-break. It
  writes in the same transaction as the Replica, under the Compute's advisory lock. A Replica that fits on no Server
  gets room by moving smaller stateless Replicas elsewhere, each started before the old one stops; nothing is killed
  to make room (decision 38). Capacity is claimed by priority class, production before previews before builds: when
  it runs short, builds wait and preview Replicas stop, and both return when capacity frees (decision 39).
- **One capacity pool.** The worker sums the Compute's total, used and free capacity and its largest free slot on one
  Server; a deploy whose Replicas do not fit is refused before it starts, with what is missing (decision 37).
- **Rebalancing** runs when a Server joins, returns from maintenance, or the spread is lopsided: it moves one Replica
  at a time, start before stop, and only for Apps with at least two Replicas; volume Apps and databases never move by
  themselves (decision 36). It moves only where the target runs at least two fewer of the App's Replicas, so no move is
  ever taken back, and only after the Compute has been calm for five minutes: no Server drained, updated or away, no
  rollout and no other move. A replacement not ready within ten minutes is stopped, and that version stays where it is
  (`src/server/runtime/replica-spread.service.ts`). An App set to "Standard" availability asked for no spread.
- **Rollouts** are a pure `step` and a pure `decide` over rows, driven by a worker loop woken by reports. Rolling
  update with a surge of one and nothing unavailable; Recreate for an App with an unshared volume, as today. A worker
  restart resumes open rollouts from their rows.
- **Scheduled jobs** fire on a Server, so they keep firing while the control plane is unreachable, as today's
  CronJobs do. The worker assigns each job to one Apps Server and puts it, with its schedule and the App's current
  runtime spec, in that Server's `workloads.desired`. The Agent fires it on time, never while its previous Run is
  still running, skips a run more than 5 minutes late (as `startingDeadlineSeconds` does today) and reports every Run
  through `report.runtime`. A job moves on a drain, a removal, a role change or a rebalance only after the old Server
  acknowledged a document without it, and after a Server loss only under the lease rule below, so two Servers never
  fire the same job. Run now is a `task.run` to the job's Server.
- **Server leases with a mesh failsafe.** Self-fencing exists so another Server can take over, and only Cron jobs
  (with any Run in progress) and Continuous PostgreSQL self-fence; nothing else is ever moved by the control plane on
  its own. The takeover set is static: every other Apps Server of the Compute. A workload belongs to the Server it was
  sent to from the moment it is sent, and every fenceable workload and volume carries an ownership epoch, raised on
  every move and persisted by the Agents. The lease is 90 s, renewed by the answer to every heartbeat; the control
  plane records each renewal with the database's clock before answering (T0), and the Agent counts from the heartbeat
  it sent, so its deadline always falls first; no Server's wall clock is ever compared with T0. Agents probe their
  takeover set over `wg0` and report each peer's last contact as an age on their own boot clock, which the control
  plane turns into a time on the database's clock. An Agent fences a workload at once when a peer answers that it
  moved, and, once its lease has expired, when no member of its set has answered within the last probe interval: it
  stops new Cron runs, ends a running one and stops PostgreSQL within a 30-second grace. With a non-empty set, a Cron
  run starts only after a fresh round trip. A one-Server Compute never fences; if the only peer is itself down, the
  Agent still fences: correctness before availability. The control plane moves work by itself only when the three
  signals of ADR 0031 hold, **every** member of the takeover set is connected and reports no contact from the lost
  Server since T0 (otherwise it opens an Alert), and the wait (T0 + 180 s for Cron jobs, T0 + 10 minutes for
  PostgreSQL) has passed on the database's clock and on the worker's own monotonic clock; after its own outage it
  first waits for every Server to heartbeat or a full lease, and after a restore it adopts the Agents' highest epochs
  before sending any document. A returning Server starts nothing before it has applied the revision its renewal names,
  and never starts a workload below an epoch it has seen. The one exception to "never twice" is a guest stopped by its
  hypervisor, whose clocks cannot see the pause: a Run or PostgreSQL already running there may overlap for at most P +
  G (40 s) after the resumed guest's first probe answer, and never more than L + P + G (130 s) in all; a guest that
  resumes still cut off overlaps only with writes from its own clients; those writes are kept apart, never merged. The
  plan defines every number once. This is Patroni's failsafe mode applied to Servers. *Amended 2026-12-08
  (below "Decisions"): a contact counts from T0 + L − P − P/2, not T0, and a due Cron run asks for its round trip.*
- **Builds** are queued in PostgreSQL and assigned with `FOR UPDATE SKIP LOCKED`, Build Servers first.
- **The failure detector, drains and autoscaling** are worker loops over the same rows. Autoscaling reads CPU,
  memory, and the proxy's per-App request rate and latency; it scales out fast, scales in after a stable calm
  period, and opens a forecast Alert when the pool nears full (decision 40). *Built 2026-12: CPU only.*

### The network

- **Containers** get addresses from their Server's subnet in `10.42.0.0/16`, allocated in PostgreSQL per Server. The
  Agent creates each container's network namespace and a routed veth with netlink: no CNI binaries, no shared bridge
  between containers, a drop for any packet whose source is not the container's own address, and masquerade only for
  traffic leaving the Compute. Containers reach each other across Servers over `wg0` with their own addresses.
- **Private addresses** keep today's names (`svc-<appId>` and Stack aliases). Each gets a stable virtual address,
  translated by the Agent's nftables to ready endpoints on any Server, and a resolver inside the Agent answers on each
  Server, scoped by the asking container's Environment.
- **Isolation** is per-App chains over identity sets in the Agent's one nftables table, enforced on both the sending
  and receiving Server. Traffic rules keep their four values. An App with no rule allows its own Environment and the
  internet; traffic between Environments is refused for every App.
- **Ingress** is `fastploy-proxy` on every Web traffic Server, bound to 80 and 443 on the host ("The proxy" below).
  Every Server takes the Web traffic role, and so is an entrance, unless the user unticks it (decision 34).
- **Cloudflare in front.** The control plane is the only fetcher of Cloudflare's IP ranges; it ships them in
  `proxy.config`, and the firewall's exemptions read the same snapshot, so the two never disagree. The proxy honours
  forwarded headers only from those sources and strips them, and Cloudflare's own `Cf-*` headers, from every other
  source. Routes that Cloudflare proxies are marked, so a request that skips Cloudflare has no visitor address to be
  allowed by. Fastploy keeps writing every record in the platform zone and in customers' connected zones, and re-syncs
  them on every change of the Compute's entrances.
- **Certificates** are issued by the control plane's worker over the same DNS-01 delegation as today
  ([ADR 0009](0009-certificates-and-entrance.md)), after checking the challenge at the authoritative nameservers,
  stored encrypted in PostgreSQL, renewed at 30 days, and delivered sealed to the Servers that route those names. A
  hostname is served on 443 only once its own certificate reached that Server, so Cloudflare never meets a wrong one.
- **TCP and UDP ports** are DNAT rules on entrances, to local Replicas when the App keeps the visitor's address and to
  any Replica otherwise. The user names the container port; Fastploy assigns a free public port, or the user asks for
  a specific free one ("Decisions").

### The proxy

- **A fork, not a dependency.** kamal-proxy's packages are under `internal/`, so it cannot be imported as a library.
  It is forked into `proxy/`, its own Go module in a `go.work` with `agent/`, keeping its `MIT-LICENSE` and adding a
  `NOTICE` that names the upstream commit it started from (`33e0f68`). A drift check reports upstream changes to the
  parts that were kept.
- **Its own binary and unit, not part of the Agent.** `fastploy-proxy` runs as `fastploy-proxy.service`, so an Agent
  self-update or crash never drops a visitor's connection. The Agent controls it through one desired-state document
  over a local unix socket, which replaces kamal's cobra CLI and net/rpc. The proxy persists the document atomically
  (kamal truncates its state file and then writes it) and serves from it after any restart, with or without the
  control plane. An upgrade drops no connection: under one systemd unit, the running proxy re-executes the new binary
  and hands it every listening socket (the tableflip pattern); the new process accepts on the same sockets and
  reports ready as the unit's main process, and only then does the old one stop accepting and drain, closing its
  WebSockets at the end of the drain window. Nothing waits in an unserved backlog, and nothing relies on
  `SO_REUSEPORT`.
- **Removed from upstream:** the CLI and RPC, automatic and on-demand TLS, the cookie-based rollout, and the
  unconditional client-address and forwarded-header options.
- **Kept:** the router and service map, targets with health checks, the load balancer, draining, request and response
  buffering, error pages and metrics (served on localhost to the Agent).
- **Not kept, because nothing in Fastploy uses them:** HTTP/3, pause and resume, read-only targets, and the rollout
  cookie and its scope.
- **Load balancing:** a random healthy Replica of the App for each request, on every Server, whichever entrance the
  request reached; a preference for nearby Replicas may come later, for Computes that span regions (decision 35).
- **Added:** targets on other Servers over `wg0`, today's middlewares (the HTTPS redirect, Traffic protection,
  Password and Team login, blocking), TCP and TLS routes for public databases, WebSockets kept through the drain
  window, and the Cloudflare-aware visitor address above.

### Data

- **Volumes** are ADR 0031's image files on the XFS volume filesystem, now created, mounted, snapshotted and cloned by
  Agent work kinds instead of a CSI driver. The Agent stages a volume and bind-mounts it into the container. A volume
  lives on one Server; an App and every App sharing its volume run there.
- **An image the control plane does not know is quarantined, never deleted,** so a control plane restored from an
  older backup cannot destroy newer data.
- **Databases** are volume Apps with one instance each, as today. PostgreSQL's point-in-time recovery uses Fastploy's
  own WAL stream and incremental base backups (`backup-runner/internal/physicalpostgres`) instead of Barman: the WAL
  stream becomes a supervised task. High availability for PostgreSQL is a new feature, not part of today's product;
  it comes after the migration, with the control plane as arbiter, for Computes with three or more Servers.
- **Backups, restores and verification** run `backup-runner` as `task.run`, with the same specs, results, per-run
  credentials and retention. Retention deletions and WAL cleanup move from Kubernetes Jobs on the Compute into the
  worker, so no Server ever holds a credential that deletes a backup.
- **Registry:** one per Compute, as today: Distribution as a system workload on one Server, stateless over the
  Compute's image storage in object storage, behind an auth proxy in the Agent that applies today's per-App credential
  rules; every Server pulls from it over `wg0`, and it is rescheduled like any stateless Replica if its Server is
  lost.
- **The control plane's PostgreSQL** is now the only record of every Compute's state, so it gets continuous WAL
  archiving with a recovery point under a minute, beside today's restic backups.

### How each guarantee is kept

| Guarantee | Kept by |
| --- | --- |
| Zero-downtime deploys | Surge one, nothing unavailable. A new Replica takes traffic only after it is available. An old one is removed from `proxy.config` and `net.config`, every affected Server acknowledges the new revision, 5 s pass, then the stop signal, its grace period, and SIGKILL. The proxy drains in-flight requests and keeps WebSockets for the drain window. A version that never becomes ready leaves the old one serving and marked Live. |
| Failures said in words, fast | The Agent reports first-hand facts (exit code, OOM, probe status and body excerpt, pull error, listening ports); `decide` turns them into today's sentences and failed stages. Recorded scenarios, converted from today's k3s recordings and re-recorded on real containerd, pin every verdict. |
| High availability across Servers | Placement spreads Replicas across Servers, and the worker rebalances them, start before stop, when a Server joins or returns (decision 36). A Server whose session and heartbeats are gone for 30 s is suspect and lost at 45 s; its stateless Replicas are replaced elsewhere, except while the gateway itself just restarted or more than half a Compute turned suspect at once. A returning Server receives a document without them and stops them. |
| Server maintenance without downtime | A drain starts each replacement elsewhere, waits until it is available and acknowledged, then stops the old one; this subsumes disruption budgets and also covers single-Replica stateless Apps. |
| The control plane away | Each Agent keeps its documents, restarts crashed containers, keeps probing, keeps its firewall, mesh, resolver and private addresses, and fires its scheduled jobs, on a one-Server Compute as on any other; after a reboot it starts every App from its persisted sealed bundles; the proxy serves its saved state. Reports wait in the Agent's journal and arrive once it returns. |
| Server loss with volumes | Nothing committed is lost silently and nothing runs twice, except the bounded hypervisor-stop case of "Server leases" above. Only self-fencing workloads move by themselves, and only when every Server that could take over confirms the lost one has not contacted it: Cron jobs, and a Continuous PostgreSQL database, restored no earlier than T0 + 10 minutes to the end of its archive (which is final by then) when its WAL stream confirmed the archive whole less than 5 minutes before T0, on a new timeline and WAL prefix, with its last commit stated. Every other database, every volume App, a lagging PostgreSQL and any move the evidence blocks get an Alert once the Server is declared lost, with a one-click "Restore on another Server" that shows the backup's time and the window it cannot bring back, warns that an unreachable Server may still be taking writes, and quarantines the old copy. If the Server returns first, nothing is lost. A returning copy is kept unattached for 7 days and offered for download, never served. |
| Isolation | Per-container network namespaces, anti-spoofing, per-App chains on both ends, Environment-scoped DNS; builds in their own namespace with egress to the internet and the registry only; the Agent refuses exec, logs or a tunnel to a container outside the Environment the control plane names. |
| TLS | Control-plane ACME over the existing delegation, wildcard per Compute and per domain, renewal at 30 days; the proxy serves by SNI with a Compute default. |
| Backups and point-in-time recovery | `backup-runner` unchanged, as tasks; PostgreSQL's own WAL stream as a supervised task; Volume Backups from an atomic snapshot; restores swap a volume in one transaction after a pre-restore snapshot. |
| Logs, terminal, tunnel | Agent streams through the session; the Replica ID replaces the pod name; the tunnel dials the database's container address. |
| Secrets | Sealed to each Server, opened only into tmpfs, never in the OCI spec, never in containerd's metadata. |

### What is deleted

- From the Servers: k3s, etcd and their snapshots, Traefik and its CRDs, cert-manager, CoreDNS, kube-router, ServiceLB,
  metrics-server, system-upgrade-controller, the CNI binaries and chain, Longhorn, the CSI driver and its sidecars, the
  `fastploy-tls-gate` sidecar, the k3s server token, its escrow and the recovery key; DbGate, pgAdmin, phpMyAdmin and
  FileBrowser (decision 31).
- From the Agent: `cmd/fastploy-node-agent`, `cmd/fastploy-csi`, `internal/agent` (the Compute Agent),
  `internal/k8sproxy`, `internal/protocol`, `gateway/kubernetes.go` and the old tunnel, the CSI gRPC layer, and the
  `k3s.*`, `cluster.*` and `k8s.proxy` kinds and capabilities.
- From the control plane: `@kubernetes/client-node`, `K3sApiAdapter`, `kubernetes-service-proxy.adapter.ts`,
  `longhorn-api.adapter.ts`, `src/server/kubernetes/`, every watch service and `ComputeWatchState`, the manifest
  builders, the k3s, Longhorn and cert-manager upgrade services, the installer shell, generation 1's routes, Netmaker,
  and the Kubernetes-message translation in `deployment-log.utils.ts`.
- From tests and CI: `@testcontainers/k3s`, the k3s helpers and specs, the `integration-k3s` job, project and runner
  label, and the k3s rollout recordings once their scenarios are converted.
- Planned and never built: CloudNativePG, Barman, mariadb-operator, Sentinel manifests, the snapshot controller,
  survivor promotion and Control Server membership.

### Superseded and amended ADRs

- [ADR 0031](0031-compute-layer.md), **superseded in part.** Kept: one Agent per Server, the protocol rules (hello,
  capabilities, fixtures, freezing), Ed25519 and X25519 identity, the signed Server release with its expiry, the Go
  installer, Ubuntu 24.04 and 26.04 (24.04 since 2026-12-15) and the kernel canary, the Agent-owned firewall table, the
  volume filesystem and image files, the `wg0` mesh and its paths, entrances by outside probe, Rebuild, and the product
  changes (no Replicated volumes, older Longhorn and physical backups not restorable). Superseded: the Kubernetes proxy,
  the sealed k3s token and escrow, the CSI driver, pod routing and k3s's network policy controller, high availability by
  Control Server count, the database operators and Barman, the cluster and its add-ons, the "fixed at install" list and
  the order.
- [ADR 0033](0033-database-branching.md), **amended:** a branch is a clone of a volume snapshot on the same Server,
  started as a plain database App; hibernation is stopping that App.
- **Amended**, each by the section above that changes it: [0002](0002-compute-credential-custody.md) (no k3s token to
  keep), [0005](0005-agent-only-compute-connectivity.md) (the Kubernetes proxy becomes the runtime streams),
  [0009](0009-certificates-and-entrance.md) (cert-manager becomes control-plane issuance),
  [0010](0010-app-variables.md) (one Secret per Deployment becomes one sealed bundle per Deployment),
  [0012](0012-preview-isolation.md) (NetworkPolicy becomes the Agent's nftables, and denies between Environments by
  default), [0013](0013-server-security.md) (the listening programs and the firewall's ordering name the runtime),
  [0017](0017-compute-addresses.md) (certificate keys held by the control plane),
  [0018](0018-public-databases.md) (the TLS gate moves into the proxy; no NodePort), [0019](0019-fastploy-backups.md)
  (the runner as a task; the WAL stream with per-prefix credentials), [0021](0021-team-login.md) (the proxy's auth hook
  replaces Traefik ForwardAuth), [0026](0026-registry-credentials.md) (pull credentials sealed per pull, no
  `registries.yaml`), [0027](0027-usage-history.md) (cgroup statistics replace the kubelet and metrics-server) and
  [0029](0029-engineering-workflow.md) (the test tiers lose k3s; Go linters join),
  [0028](0028-api-server-and-spa.md) (the Compute, database, volume and backup areas convert once, on the runtime,
  before the cut; generation 1's Agent routes are deleted rather than moved; Netmaker leaves the host's budget),
  [0030](0030-multiple-instances.md) (no watches and no watch leases: Agents push sequenced reports to any API
  instance) and [0032](0032-dashboard-experience.md) (the Compute page without Control Servers, survivor promotion
  or a recovery key, built before the cut).
- [0008](0008-domains-and-routes.md) gets a status line for decision 31. One mention each, changed with the docs:
  0006, 0007, 0022, 0024 and 0025. 0003 and 0011 are history.

## Decisions

The owner set the principle on 2026-12-04: any developer connects one or many Servers and deploys full-stack Apps,
and Fastploy handles scaling, security, backups and every tedious server task, seamlessly, as Vercel or Railway do.
Each decision below follows it and keeps parity with today's product, except decision 31, a deliberate removal the
owner chose. The first four are the owner's own answers.

1. **No partial restore.** The owner's Apps return only after every feature of today's dashboard, REST API and CLI
   (except what decision 31 removes on purpose) works on the runtime, Kubernetes is gone in code, dependencies, tests,
   CI, docs and terms, and every test is green. *Why:* the owner wants no half-done work in production.
2. **Nothing is ever shown as unavailable.** There is no interim state in which a Compute refuses a feature; the
   migration ships when everything works. *Why:* same.
3. **The control plane issues certificates and holds their keys,** encrypted in PostgreSQL and delivered sealed to the
   Servers that route the names. This amends ADR 0017. *Why:* the control plane already holds every variable and can
   change the Servers' software, so keys on the Servers bought no real protection; Rebuilds need no re-issuance.
4. **Traffic between Environments is refused for every App** by default; an App with no Traffic rule reaches its own
   Environment and the internet. *Why:* ADR 0012's promise held only for Apps with a policy.
5. **Public TCP and UDP ports follow Railway's model.** The user names the container port and protocol; Fastploy
   assigns a free public port at random from 10000 to 65535, or the user asks for a specific free port from 1024 to
   65535 other than Fastploy's own (22, 53, 80, 443 and 51820, and the shared database ports 5432, 6543, 6379 and
   27017). One App owns a number for TCP and UDP on its Compute. Every number in use today stays valid. The 30000 to
   32767 range, a NodePort artifact, goes. *Why:* no Kubernetes limit to inherit, and nothing to choose unless the user
   wants to.
6. **Scheduled jobs keep firing when the control plane is unreachable**, from the Server the worker assigned them to,
   under the lease and mesh failsafe above. *Why:* parity: today's CronJobs fire without the control plane.
7. **Point-in-time recovery is part of parity, as a schedule the user adds.** Continuous PostgreSQL runs on the
   Organization's backup storage, now that the WAL stream no longer needs a bucket of its own (amends ADR 0019); a
   database gets the daily logical Backup by default (ADR 0019, amendment of 2026-12-19), and Production PostgreSQL the
   continuous one too (amendment of 2026-12-27). *Why:* a lost Server then
   costs seconds of writes, not a day, for the databases whose owners chose it.
8. **Every Volume gets a daily Volume Backup schedule by default,** kept 7 days, as databases already do; the user can
   change it. *(Amended 2026-12-23: a preview's Volumes get none.)* A database's Volume gets one only if the database never had a database Backup schedule, so every database is backed up by default; once an enabled one covers it, the Volume Backup made by default goes, and one a person made or changed stays. Turning a schedule off or deleting it brings no other. *Why:* without Longhorn's copies, a backup is what brings a volume App back after a Server loss.
9. **Fastploy never silently loses committed data after a Server loss, and never runs a workload twice** (the one
   exception, a guest stopped by its hypervisor, overlaps for at most P + G after its first answer and never more than
   L + P + G, 130 s; see "Server leases" above).
   Stateless Apps reschedule by themselves. Only workloads that fence themselves relocate by themselves, and only
   when every Server that could take over confirms it was not contacted: Cron jobs, and Continuous PostgreSQL whose
   archive its WAL stream confirmed whole less than 5 minutes before the loss, restored to its usable end after
   T0 + 10 minutes with its last commit stated. MySQL, MariaDB, MongoDB, Redis, ClickHouse, volume Apps and a lagging PostgreSQL never
   move by themselves: an Alert opens once the Server is declared lost, with a one-click "Restore on another Server"
   that shows the exact backup time and data-loss window and quarantines the old copy; if the Server comes back
   first, nothing is lost. A restore elsewhere that ends before its swap gives the old copy back, so a Server that comes
   back after it runs it again. *Why:* Replicated volumes lost nothing on a Server loss; an automatic restore of a stale
   backup, or a second writer beside a partitioned one, would.
10. **Autoscaling is part of parity.** *Why:* today's product has it.
11. **No Control Servers, and no "Standard" or "Highly available" choice when adding a Server.** High availability
    follows the number of Servers by itself: from two Servers on, Replicas spread, lost Replicas are replaced, and
    volume Apps come back elsewhere. Roles stay Apps, Builds and Web traffic. *Why:* without etcd the choice means
    nothing.
12. **One registry per Compute, as today, on object storage only.** A Compute stores its images on Fastploy's storage
    under its own prefix by default, or in a Storage Connection the Organization picks; the option to keep images on
    the Compute's own Servers goes, because a Server loss would lose them. The space used is metered and shown.
    *Why:* parity and no lost images, without a registry on every Server.
13. **Docker or another container runtime may stay on a Server.** Fastploy's containerd has its own root and socket.
    An accept in Fastploy's own nftables table cannot override Docker's `FORWARD` drop, so the Agent adds its accepts
    to Docker's `DOCKER-USER` chain (or the `FORWARD` chain when there is none), re-asserts them whenever Docker
    rewrites its rules, and drops traffic from Docker's bridges into Fastploy's containers; a drill runs on a Server
    with Docker. *Why:* developers connect the machines they have.
14. **No recovery key and no token escrow.** With no etcd and no k3s token, there is nothing for them to protect.
15. **nilaway blocks from its first day.** Every finding is fixed in the code, never excluded by package or comment.
    *Why:* the repository allows no suppressions, and code nilaway cannot prove is code worth restructuring.
16. **Amended ADRs get a status line now, with this ADR; their bodies stay as history.** ADR 0031's plan moves to
    `docs/archive/` once the runtime is built.
17. **Product language moves to Vercel's words** where they mean the same: Team, Access tokens, Build logs and Runtime
    logs, Cron jobs (with `crons` in `fastploy.yaml` and `/crons` in the API), Deploy Hooks, Firewall for the request
    controls and Open ports for Server port rules, Promote in the dashboard, and "Previews run in". Fastploy keeps its
    own terms where Vercel has none: Compute, Server, Replica, Volume and the rest listed in
    [the runtime UX invariants](../runtime-ux-invariants.md). *Why:* users arrive from Vercel.
18. **"Fastploy OS" keeps its name** and means the signed Server release: the Agent, the container runtime and the
    proxy.
19. **The `EVICTED` run failure folds into `OUT_OF_RESOURCES`; "Volume at risk" means the volume filesystem running
    out of space or a quarantined image.** *Why:* both named Kubernetes and Longhorn behaviour. *Status: neither reason
    exists; a run fails with one of `APP_JOB_RUN_FAILURE_REASONS` in `src/shared/model/app-job.model.ts`.*
20. **Volumes stay image files on the volume filesystem,** which snapshots and branching need. The fsync preflight of
    ADR 0031 decides at install whether a loop file is fast enough and names the block device to use when it is not.
21. **Daily log archives stay on the control plane,** as today.
22. **Generation 1's physical PostgreSQL chains are not kept.** Its Servers are wiped and the backup set holds
    logical dumps.
23. **The restore loads every database, Redis included, and restores the E2E Lab with its public databases;** the
    backup set and its age key are kept until the owner deletes them. *Why:* parity and no irreversible step taken on
    the owner's behalf.
24. **The whole rebuild comes before the restore:** ADR 0028's API, worker and single-page dashboard with Next.js
    deleted, ADR 0032's dashboard as far as today's rebuild plans it, and this runtime, as one program. *Why:* the
    owner wants a platform restructured before any users, without bloat, and the owner's Apps restored once onto
    the finished one.
25. **Features today's product does not have come after the restore:** Fastploy's own Data browser (decision 31),
    PostgreSQL high availability, database branching (ADR 0033), the relay and NAT traversal for Computes without a
    public Server, user namespaces for Apps, Rebuilding a Compute, adding many Servers from one list, automatic
    right-sizing of reservations (decision 41) and scale to zero (decision 42).

26. **Port 80 always redirects to HTTPS,** a request Cloudflare sends with `X-Forwarded-Proto: https` included.
    Today's Traefik takes the scheme from that header and serves such a request in plain HTTP between Cloudflare and
    the Server when a zone uses Cloudflare's Flexible mode. *Why:* nothing should travel in clear text, and the
    Domains page already asks for Full (strict).
27. **Fastploy writes the DNS-only records in customers' connected zones with a 60-second TTL,** as in the platform
    zone, instead of Cloudflare's automatic 300 s. *Why:* an entrance change then reaches every zone within one wait.
28. **Blocked addresses also match as ranges for visitors Cloudflare forwards;** Traefik could match only single
    addresses. *Why:* the setting already accepts ranges for direct visitors, so it now means the same everywhere.
29. **Cloudflare's headers are stripped from requests that do not come from Cloudflare.** Traefik passed them through,
    so an App that trusted `Cf-Connecting-Ip` could be spoofed by a direct request.
30. **No Cloudflare Origin CA certificates and no Cloudflare Tunnel for Computes.** Origin CA breaks the moment a
    hostname goes DNS-only and cannot serve built-in hostnames; a Compute tunnel is not part of today's product and
    would need its own ADR.
31. **The third-party database tools and the file browser are removed, not rebuilt.** DbGate, pgAdmin, phpMyAdmin
    and FileBrowser leave the product with their UI. Users keep every database's connection strings and
    `fastploy db connect`, which reaches any database from any local client without public access, and download a
    volume's files through the Agent's archive stream. Fastploy's own Data browser (tables, rows and a query editor,
    read-only by default and audited, and a simple file browser, over the Agent's exec and archive streams with no
    extra container) comes after the restore. *Why:* each tool is a third-party web app with its own login running on
    customers' Servers, a security surface Fastploy does not control; each costs a container and a hostname; and none
    is core to a Vercel- or Railway-style product.
32. **The installer takes a Server as its developer has it, and refuses only what Fastploy cannot live beside**
    Its preflight refuses cgroup v1, a missing kernel module, another runtime configured inside Fastploy's
    own directories (`/var/lib/fastploy`, `/run/fastploy`, `/etc/fastploy`), a network inside the container range
    `10.42.0.0/16` or Docker address pools that overlap it, and a socket on a port Fastploy binds (TCP 80, 443, 5432,
    6379, 6543 and 27017, UDP 443 and 51820, and 53 only when bound on every address, so systemd-resolved stays). A
    wider route that holds the container range, such as a private network's `10.0.0.0/8`, passes: the container
    subnets' routes are more specific. It no longer looks for k3s, Longhorn or netclient: a k3s still running fails
    the address check by its own `10.42.0.0/16`, and nothing else of theirs is in the way. In every routing table, a
    route whose gateway, or an interface whose address, lies inside the range is refused too, and Docker's settings
    are read from `/etc/docker/daemon.json`, the snap's `daemon.json` and `dockerd`'s flags in `docker.service`'s
    drop-ins. *Why:* decision 13; developers connect the machines they have, and every refusal names something the
    user must change.
33. **Every new Compute runs the runtime, and every Server joins it the same way.** A new Compute is
    generation 2 and gets no Netmaker network. Its first Server and every one after install with one command,
    `curl … https://agents.<platform domain>/install.sh | sudo sh`, which asks for the setup code the dialog shows
    (never on the command line, where `ps` shows it); a code lasts an hour and installs one Server, and a new code
    leaves earlier ones valid, so several Servers can be added at once.
    The dialog that shows the command follows that code's install step by step and names the Server it enrolled;
    the Compute is ready once its first Server reports `installed`. The dialog offers no role: Control Servers are
    gone (decision 11) and the roles a Server can take arrive later. *Why:* the old `/install` command and its
    Kubernetes roles enroll nothing on the runtime, and adding the first Server and the tenth should look alike.
34. **Every Server is an entrance by default.** A Server joins with the Web traffic role ticked, so it runs the proxy
    and its address goes into the Compute's DNS records; the user may untick it, for a Server without a public
    address, for example. *Why:* more entrances means no single front door to lose, and with the proxy reaching every
    Replica over `wg0` (decision 35), any entrance serves any App.
35. **The proxy sends each request to a random healthy Replica of an App, on any Server,** reaching Replicas
    on other Servers over `wg0`. A preference for nearby Replicas may come later, for Computes that span regions.
    *Why:* an even spread whichever entrance a visitor reaches; within one region the extra hop over `wg0` costs less
    than an uneven load. A strict turn would pin a visitor whose every page loads one more request, such as its
    favicon, to one Replica of two.
36. **The worker rebalances Replicas** when a Server joins, returns from maintenance, or the spread across Servers is
    lopsided: one Replica at a time, start before stop, and only for Apps with at least two Replicas. Volume Apps and
    databases never move by themselves. *Why:* a Compute that grows should use its new Server without a redeploy, and
    an App with two or more Replicas always keeps one serving while another moves; data stays where it is.
37. **The Compute is shown as one capacity pool:** total, used and free CPU and memory, and the largest free slot on
    any one Server. A deploy whose Replicas do not fit says so before it starts, naming what is missing. *Why:* the
    user thinks in one Compute, as on Railway, and a deploy that fails halfway after a build wastes their time.
38. **Placement spreads by default, and makes room instead of failing.** Replicas of an App go on different Servers
    first; a Replica that fits on no Server gets room by moving smaller stateless Replicas elsewhere, each started
    before the old one stops. Nothing is killed to make room. *Why:* the pool's free space is often split across
    Servers, and packing it must never cost a running App its availability.
39. **Priority classes: production before previews before builds.** When capacity runs short, lower classes yield:
    builds wait in the queue and preview Replicas stop, and both come back on their own when capacity frees. *Why:*
    production traffic is what the user pays for; a preview or a build can wait a minute.
40. **Autoscaling reads CPU, memory, and the proxy's per-App request rate and latency.** It scales out fast and scales
    in only after a stable calm period, and opens a forecast Alert when the trend says the pool will soon be full.
    *Why:* request rate and latency see load that CPU alone misses (an App waiting on its database), fast-out and
    slow-in avoids flapping, and the user hears about a full pool before a deploy refuses. *Status: built for CPU only
    (`src/server/runtime/autoscale.utils.ts`); memory, request rate, latency and the forecast Alert are not built.*
41. **Reservations are right-sized automatically from measured usage, applied by a rolling deploy, after the
    restore.** *Why:* reservations guessed by hand waste the pool or starve Apps, and a rolling deploy changes them
    without downtime; it is a new feature, so it waits for the restore (decision 25).
42. **Idle Apps scale to zero, after the restore.** The proxy holds the first request while a Replica starts. *Why:*
    previews and rarely used Apps should not hold capacity, as on Vercel; a new feature, after the restore
    (decision 25).
43. **PostgreSQL runs a slim base image per major version, and each extension is its own image the Agent mounts.**
    Fastploy still builds and pins every image. A database chooses PostgreSQL 18 or 19 (18 by default until 19.1)
    and gets the latest minor of its major; extensions are enabled per database and mounted read-only through
    PostgreSQL 18's `extension_control_path`, so a database pulls only what it uses, the catalog grows without
    rebuilding the base, and a PostgreSQL patch never waits on an extension. An extension that needs
    `shared_preload_libraries` restarts the database once, said before it happens. An 18 database upgrades to 19 in
    place with `pg_upgrade` and a pre-upgrade snapshot. *Why:* one image with every extension made every database
    carry PostGIS's libraries, limited the choice to what we baked in, and tied extension updates to PostgreSQL
    updates; owning the container runtime makes image mounts simple, where Kubernetes needs a newer feature gate.

## Amendment, 2026-12-08: a Cron job leaves a Server that lost power, and fires with its only peer down

DR-29 ran "Server leases" on real Servers and found two gaps:

- **A Cron job almost never left a Server that lost power.** A Server dies some time before its next heartbeat, up to
  H (15 s) after its last renewal (T0), and until then it probes its peers every P/2. A peer therefore almost always
  reported a contact at or after T0, which blocked the move: the job waited for the dead Server, with
  `STUCK_ON_LOST_SERVER`. It moved only when the Server died within about a second of T0.
- **With its only peer down, a Cron job's owner skipped its runs.** A run needs a round trip that started at or after
  its due time, within P (10 s). On a two-Server Compute whose other Server is down only a heartbeat can be one, and
  heartbeats keep a fixed 15-second phase, so a job could skip every due time until the peer came back.

A contact after T0 does not show that the lost Server may still run anything; only a contact late enough to have kept
it unfenced past its lease does. The rule is now:

1. **On the Agent, an answer vouches only within P/2 of its probe.** A member's answer resets the P window and counts
   as a round trip only when it came back within P/2 of the probe it answers; an answer saying "moved" fences whenever
   it comes. Probes go every P/2, so one lost datagram is still no silence.
2. **A due Cron run asks for its round trip.** When a run fell due and no round trip that started at or after its due
   time came back, the Agent sends a heartbeat at once instead of waiting for the next one (after a report that failed,
   only once its retry is due). The firing rule itself is unchanged.
3. **An Agent restart starts its watch again.** The contacts are written every P, so one received in the last P before
   a restart may be lost: a restarted Agent keeps the contacts it wrote but reports watching only since its start.
4. **The control plane moves a lost Server's work only when every member watched it from T0 + L − P − P/2 (T0 + 75
   s) on and heard nothing from it since then** (before: watched since T0 and heard nothing since T0). The waits,
   the three signals, the outage clamp and the rest of the rule are unchanged.
5. **The moved job's due times start after the latest of T0, every member's last contact with the lost Server and
   every member's watch start** (before: T0).
6. **The move is called off when the lost Server renewed since the verdict.** The move's transaction reads its last
   renewal under a row lock, so a renewal either came first and is seen, or waits for the move and its answer names
   the document without the jobs. A lost Server without a lease row has nothing to lock, so nothing moves off it.
7. **A heartbeat renews only when it is fresh.** The control plane takes a heartbeat's lease report only when the
   database's clock is at most 30 s after the `sentAt` the Agent wrote, and never from a heartbeat sent before the one
   that renewed last (`server_lease.sentAt`). Any other heartbeat still records its Runs, but renews nothing and is
   answered without a renewal.
8. **Nothing fenceable runs while the takeover set is unknown.** The Agent loads its network and workloads documents
   from disk before its lease, Cron jobs and probes start. Until a network document is loaded (none on disk, or one
   that cannot be read), the takeover set is unknown, not empty: no fenceable workload may run and no Cron run fires.
   Only a loaded document that lists no other Server makes a one-Server Compute. And an answer that comes before the
   workloads document is loaded vouches for nothing, as the fence rule could not yet see what it would vouch for.

**Why no due time runs on two Servers.** Let B be the lost Server, T0 its last renewal on the database's clock, `sent`
when the heartbeat that T0 answered left B (before T0), and D = `sent` + L its deadline on `CLOCK_BOOTTIME`, which
counts a suspend: D is never after T0 + L. Let Y = T0 + L − P − P/2.

- *B is fenced from T0 + L on.* Past D, B's fence rule is judged before every decision and every second, and a fence
  holds until a renewal, which would be a later T0. So if B could run anything at a time t ≥ T0 + L, it was unfenced
  at T0 + L itself: a member had answered, within the last P and within P/2 of its probe, a probe B sent. That probe
  left at or after Y, and the member received it, a contact, between Y and T0 + L.
- *The control plane sees every such contact.* Each member's renewal the verdict reads came at or after T0 + 180 s,
  and a heartbeat renews only within 30 s of the moment it was sent (7), its contacts measured after that moment, so
  the report was made at or after T0 + 150 s, after T0 + L. No heartbeat sent earlier replaces it.
  The member watched from Y on, so the report holds every contact since Y, as a time never earlier than the real
  one. With every contact before Y, B was fenced at T0 + L and has been since; a Run in progress there got its stop
  signal then and SIGKILL by T0 + L + G + 1 s (T0 + 121 s), before the job moves at T0 + 180 s.
- *B fired no due time after `since`.* B starts a Run due at d only on a round trip that started at or after d and
  only while unfenced, so before T0 + L: a heartbeat answered, whose renewal is at or before T0, or a probe a member
  received at or after it left, a contact in that member's report, or one lost to its restart before the watch start
  it reports. So d is at or before T0, a contact or a watch start, and the new owner fires only the due times after
  the latest of them.
- *A returning B fires nothing it lost.* A rebooted B's times are void, so its lease has expired. It loads its
  documents before anything runs (8): with its network document, the first decision fences every job its workloads
  document gives it, before any answer can vouch for it, and only a renewal, naming a document without the moved job,
  lifts the fence; without a network document, nothing fenceable runs at all.
- *The renewal race is closed* by the row lock (6). A heartbeat a due run asks for (2) is a renewal like any other.

The assumptions are those of the rule before: the Servers' wall clocks agree with each other and with the
database's on a due time (cron's times are wall-clock times) and, well within the 60 s the wait leaves, on a
heartbeat's `sentAt` (7); the database's clock does not step back between T0 and the members' renewals; and a guest
stopped by its hypervisor is the bounded exception above.

**What changes for users.** A Server that loses power has its Cron jobs moved after T0 + 180 s (plus the time ADR
0031's three signals take), and their due times since its peers last heard from it run on the new Server once, late.
A Server cut off from the control plane but heard by its peers more than a minute after T0 keeps its jobs, as before,
and the Alert says a peer heard from it more than a minute after it last reported to Fastploy. With its only peer
down, the job's Server fires each due time a heartbeat's round trip after it. Pinned by `lease_test.go` (a random
model check of both facts above, and the deaths around the deadline), `cron_test.go` (firing on the heartbeat a run
asks for), `server-loss.utils.unit.spec.ts` and the Cron job and lease integration specs; drill 10's step 11 and
`tools/drills/dr-loss.sh` cases 4 to 7 prove it on real Servers.

## Amendment, 2026-12-26: every database updates in place, on a copy

Decision 43 gave PostgreSQL an upgrade with Undo. Every other engine moves to the release its template offers the same
way, from the database's Version settings: the database stops, its Volume is saved, and the release starts on a clone
of it. The Volume's own image is kept apart until the Deployment runs, so a release that does not start costs nothing:
the database runs its own release again on its own image. Undo clones the saved copy back for 7 days.

- **On a copy, not on the Volume itself.** Going back is then a change of image, not a restore, and needs
  no room of its own. The copy shares its blocks with the original, so it is made in seconds, and it takes the
  original's place, so the pair is promised its room once: a Server whose Volumes are all promised still updates its
  databases. It is refused only where the data could not be written once more in the Server's free space.
- **Offered by the template, one step at a time.** First the newest release of the database's own series, then a series
  whose template entry names it in `updatesFrom`, which `tools/verify/verify-database-updates.sh` proves with both
  images. Never an older release, and nothing for an image that is not the template's.
- **Pressed, never automatic.** PostgreSQL's minor releases keep its data's format and come with each deploy. The other
  engines rewrite system tables or files as they start, so their owner picks the moment.
- **No roll back across it.** A Deployment from before a database's version changed is refused: its release would start
  on data another one wrote.

## Amendment, 2026-12-27: a Volume moves while its Apps run, and databases get Servers of their own

A move used to stop the Volume's Apps for the whole copy, which for a large database is hours. Its Server now copies a
snapshot while they run, then what changed since, round after round, until little is left. Only then do they stop, for
the last changes and the start on the other Server.

- **Blocks, not files.** A Volume is one image file, so the copy is that file's blocks and works the same for every
  engine and any files. Two snapshots of one image differ in the extents they no longer share, which the filesystem
  lists without reading the data.
- **Checked by both sides.** Each round carries a digest of what was sent, and after the first round the target
  compares the blocks it has with the source's, so a round that breaks off is repeated without starting again. The
  Volume changes Servers only when both digests of the finished image are equal.
- **The source stays whole until then.** A copy that fails, a cancelled move and a lost target all end with the Apps on
  the source, and the old image is kept for a day after a move that worked.
- **Stopped when there is no room.** The snapshots keep every block the Apps write over during the copy. A Server with
  less than 6% free copies with the Apps stopped, and the dialog says so before the move.
- **A database's Server can be chosen, and a Server can be for databases.** The Databases role takes databases, beside
  Apps or alone. A Server with only that role is a Database Server: new databases go there first, and no App takes
  memory from them.

## Amendment, 2026-12-27: disks take what is used, and Volumes grow by themselves

The volume filesystem's loop file used to be allocated whole when a Server joined, three quarters of the disk, so a
Server looked full with almost nothing on it, and a Volume held the size someone guessed on the day it was made.

- **The loop file is sparse and never overcommitted.** The Agent keeps a few GiB of allocated room ahead of the Volumes'
  writes and holds the rest out of use, so a write never meets a full root: that would reach a database as an I/O
  error, which is why the file was allocated whole before. A crash can leave a block allocated twice, never missing.
- **The root keeps 10%,** between 10 and 50 GiB, twice that with the Builds role, instead of a quarter or 40%. The
  Agent watches it every second rather than leaving it to one calculation at the install.
- **A Volume starts small and grows before it is full,** while its containers write, up to a largest size a person sets
  (100 GB unless they do). Room is still promised by size, so growth is refused where the Server has none, and an Alert
  says so.
- **What is deleted comes back** to the Server within the hour. A Volume's size itself never shrinks: XFS cannot.
- Not chosen: thin provisioning with LVM (needs a device of its own, and a full pool fails every Volume at once), and
  quotas on one shared filesystem (no snapshot of a single Volume, and a move would copy files, not blocks).

## Consequences

**Gains**

- One source of truth. The rollout verdict comes from facts the Agent observed, not from inferring a second system.
- No quorum on customer Servers. Two Servers behind NAT are as good a Compute as three public ones; high availability
  of stateless Apps needs two Servers, not three.
- Much less on each Server: the Agent, containerd, the proxy on Web traffic Servers, and the Apps.
- CI loses the k3s jobs. Runtime tests are Go tests against a fake runtime, real containerd in a privileged guest, and
  TypeScript integration tests against a fake Agent.
- The user-visible surface loses its Kubernetes leaks (pod names in logs and the API, `NAMESPACE_ONLY`, NodePort copy).

**Costs and risks**

- Fastploy owns a scheduler, a rollout controller, a service proxy, a resolver, isolation rules and an ingress proxy.
  Each is small and tested against the behaviour it replaces, but it is code Kubernetes used to own.
- **Event loss** would make the dashboard lie; the epoch, sequence, 409 and snapshot scheme and the digest heartbeat
  are the defence, with a contract test for every failure case.
- **Isolation bugs** are security bugs. Anti-spoofing comes first, the rule matrix is one table test, and drills check
  preview-to-production on one Server and across Servers.
- **Rootless BuildKit** under Ubuntu 26.04's restriction of unprivileged user namespaces needs an AppArmor profile or
  a rootful BuildKit inside a user namespace; a spike decides.
- **Secrets off disk** depends on `fastploy-init` keeping PID 1 and signal semantics.
- **The control plane as the only arbiter.** Everything keeps running while it is away; only a Server cut off from the
  control plane and from every Server of its takeover set stops its Cron jobs and Continuous PostgreSQL, even when
  that set's only Server is down too. Its own backups become continuous.
- **Registry garbage collection** needs builds paused, as today.
- **Between the purge of Kubernetes from the Agent and parity, `main` cannot run Apps on any Compute.**
  No Compute runs Apps today, and production keeps releasing the dashboard and API.
- **The owner's Apps stay offline for the whole program**, by the owner's choice, until parity, ADR 0028's cut, the
  removal of Kubernetes and the docs are done.
- **Two bodies of work meet in the same files.** A runtime slice switches a domain service and deletes its Kubernetes
  path; the area slice that converts the service's pages follows it directly. The program orders them so neither is
  written twice.

## Not chosen

- **Keeping k3s as ADR 0031 planned.** Every reason in the context stays: the second source of truth and the inference
  around it, etcd quorum rules customers' Servers cannot meet, the CSI sidecars, snapshot controller and operators,
  the CI minutes, and the coupling. Much of the work done on ADR 0031 so far was making Kubernetes fit (the Kubernetes
  proxy, watch resumption, rollout recordings), not product.
- **Nomad.** Its licence is the Business Source License, which limits offering it as part of a competing hosted
  service. Its servers keep their own Raft state, so either customer Servers hold a quorum (the etcd problem again) or
  Fastploy runs a server cluster per Compute. Service discovery needs Consul or Nomad's own catalog, volumes need CSI,
  and Fastploy would still write the ingress, isolation, certificates and the rollout verdicts.
- **The Kamal model** (SSH from a deploy machine to Docker on each Server, with kamal-proxy). Fastploy's Servers accept
  no inbound connection and may sit behind NAT; Kamal has no scheduler, no private network or isolation between
  tenants, and no reconcile loop that restores desired state. kamal-proxy itself is the part worth taking, and is.
- **A rewrite in Rust.** The Agent, gateway, backup runner and kamal-proxy are Go, as are containerd's client,
  netlink, nftables, wgctrl and remotedialer. A rewrite would delay the owner's Apps for no gain the linters, nilaway
  and `-race` do not already buy.
- **Docker Swarm and Podman with systemd units.** Swarm keeps a Raft quorum of managers and a VXLAN overlay inside
  `wg0`; Podman has no multi-Server scheduling, so everything above would still be written.

## Sources

- containerd 2.x client: https://pkg.go.dev/github.com/containerd/containerd/v2/client
- containerd live restore and shims: https://github.com/containerd/containerd/blob/main/docs/ops.md
- kamal-proxy: https://github.com/basecamp/kamal-proxy
- kube-proxy nftables mode: https://kubernetes.io/docs/reference/networking/virtual-ips/
- Kubernetes rolling update and disruption semantics:
  https://kubernetes.io/docs/concepts/workloads/controllers/deployment/
- Kubernetes horizontal autoscaling algorithm:
  https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/
- Nomad licence: https://www.hashicorp.com/en/license-faq
- Ubuntu unprivileged user namespace restrictions:
  https://ubuntu.com/blog/ubuntu-23-10-restricted-unprivileged-user-namespaces
- nilaway: https://github.com/uber-go/nilaway
- golangci-lint: https://golangci-lint.run/
- The research maps behind this ADR are summarized in the plan's section "Resolved between the research maps".
