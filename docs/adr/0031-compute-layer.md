# ADR 0031: The Compute layer: one Agent per Server, one protocol, and a stack built to last

Status: Accepted, and superseded in part by ADR 0034 (below).

Superseded in part by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04), which removes Kubernetes. Kept: one
Agent per Server, the protocol rules, identity, the signed Server release, the Go installer, the firewall table, the
volume filesystem, the mesh, entrances, Rebuild and the product changes. Superseded: the Kubernetes proxy, the k3s
token and its escrow, the CSI driver, pod routing, high availability by Control Server count, the database operators
and Barman, the cluster, the fixed-at-install list, and the order. The Server terminal this ADR gives the Agent (its
terminal socket and the `terminal` capability) was removed on 2026-12-20; see the note in
[ADR 0013](0013-server-security.md). The browser's terminal below is the App shell, which stays.

The owner decided on 2026-11-24 that this is the long-term design, not a first version:

- Servers behind NAT are supported;
- high availability follows the number of Servers;
- Longhorn is removed;
- no VPS is rented for drills.

Amends [ADR 0002](0002-compute-credential-custody.md), [0005](0005-agent-only-compute-connectivity.md),
[0009](0009-certificates-and-entrance.md), [0013](0013-server-security.md), [0017](0017-compute-addresses.md),
[0018](0018-public-databases.md) and [0019](0019-fastploy-backups.md), as each section says.

## Context

Fastploy has no customers. The only Compute, `internal-compute`, has two Ubuntu 26.04 Servers owned by the owner:
`test-bed-1` (Control Server) and `test-bed-2` (App Server). They hold real data. They move to this design
once the control plane is rebuilt ([ADR 0028](0028-api-server-and-spa.md)). Until the first customer adds a Server,
the Agent protocol, enrollment, the network and the cluster layout can change without compatibility.

### How it is built today

- **Two Agents per Compute:**
  - the Server Agent, root on every host, with three work channels and a terminal socket;
  - the Compute Agent, a pod with the remotedialer tunnel and the Kubernetes proxy, reconnected every 15 minutes for
    revocation.

  Both use static bearer secrets that never rotate.
- **Four version lines**, with features gated on version-string constants or 404s.
- **Two networks stacked:** flannel VXLAN inside a Netmaker WireGuard mesh, which leaves pods about 1,230 bytes of MTU.
  Fastploy patches both the Netmaker server and netclient, and the mesh's state lives on the control-plane host.
- **Four ways to change a host:** Agent operations, `chroot /host` Jobs, system-upgrade-controller, and about 1,100
  lines of shell installers in TypeScript strings.
- **Storage and the registry break most often:** Longhorn in about 20 fix PRs in three months, the registry in about
  18. Longhorn is handled in 42 non-test files (12,862 lines), and its own guidance asks for 4 vCPU and 4 GiB per node,
  three nodes and 10 Gbps.
- **The product leans on Longhorn.**
  - `AppVolume.storageType` defaults to `REPLICATED`.
  - Volume Backups, continuous PostgreSQL protection, shared volumes (the WordPress Template, Compose stacks), the
    registry and Server removal all need Replicated volumes.
- **Database Templates:** PostgreSQL 18 (`ghcr.io/fastploy/postgres`), MySQL 9.7, MariaDB 12.3, MongoDB 9.0, Redis 8.10
  and ClickHouse 26.8, each as one replica.

## Decision

### One Agent per Server

- **One Fastploy Agent per Server** (`fastploy-agent`, Go, root), and the only thing that changes the host.
  - It upgrades k3s itself, drained, one Server at a time.
  - Removed: the in-cluster Compute Agent and its RBAC, the poll loops, `keepAlive`, the `chroot /host` Jobs and
    system-upgrade-controller.
- **On a Control Server, the Agent proxies the Kubernetes API** with short-lived tokens for a scoped ServiceAccount,
  never `k3s.yaml`.
- **One session** to the gateway carries work, results, artifacts, the terminal, the Kubernetes proxy and the mesh's
  signaling.
  - Wake-ups come from the database.
  - Watches resume from their `resourceVersion` when Cloudflare drops the WebSocket.
  - Revoking a Server closes its session at once.
- **Self-update also works over plain HTTPS,** with the 90-second rollback, so a session bug never strands a Server.
- **Agents use their own hostname,** `agents.<platform domain>`.
- **The Agent gateway holds the sessions.** `fastploy-agent-gateway` (Go, in the control-plane image, as today)
  terminates each Server's session: one WebSocket, multiplexed by remotedialer as today, which keeps
  [ADR 0030](0030-multiple-instances.md)'s peering possible. The API and the worker reach a Server through the
  gateway's internal HTTP endpoint, which forwards over that session; the gateway keeps no other state. The browser's
  terminal and the CLI's database tunnel stay WebSockets on the API, bridged through the gateway. Several gateways are
  [ADR 0030](0030-multiple-instances.md)'s concern.
- **Today's Agent routes stay** until the last Server on the old Agent is wiped (step 8 of the order below), because
  the rollback of the move depends on them.

### The Agent protocol

- A hello opens every session: protocol version, capabilities and host facts. Features are gated on capabilities
  (security reports, blocking, country ranges, key removal, the sign-in watch, the kernel choice and fallback, the
  terminal, updates, the mesh), never on version strings or 404s.
- Messages are defined once: Go structs and Zod schemas are checked against shared JSON fixtures in both suites.
- The control plane serves protocol N and N−1.
- The protocol is frozen once the owner's Servers run on it. Later changes bump the version and need an ADR.

### Identity and secrets

- **Every Server has an Ed25519 key pair.** Enrollment registers the public key, and each session signs the gateway's
  challenge. TLS ends at Cloudflare, so client certificates could not reach the gateway.
- **Every Server holds the k3s server token,** sealed to its key by an existing Control Server. Any Server can then be
  promoted. This amends ADR 0002 and ADR 0005, which kept it on Control Servers only. A compromised control plane
  could still join a Server.
- **Token escrow.** The token is also sealed to a recovery key that the Organization's owner downloads. Fastploy keeps
  only the ciphertext, which makes etcd snapshots restorable.

### One signed Server release

- **The Agent binary and the Server bundle are one release.** The bundle lists the k3s version and the add-on
  manifests, and it is signed with the release keys of [ADR 0025](0025-signed-releases.md). It carries an expiry: a
  Server refuses to install or join with an expired bundle, and one already installed keeps running. One version line
  replaces today's four.
- **The installer is the Agent.**
  - `curl | sh` downloads it, verifies it and runs `fastploy-agent install`.
  - Install, join, repair, role changes and uninstall are idempotent Go steps that report progress.
  - Preflight checks every Server:
    - resources and Ubuntu 24.04 or 26.04;
    - no active ufw;
    - the volume filesystem;
    - its fsync latency;
    - the Server's reachability, classified by an outside probe from the control plane, not by its own addresses.

### The Server

- **OS:** Ubuntu 24.04 LTS or 26.04 LTS.
  - *Update, 2026-12-15:* the owner widened this from 26.04 only, since most providers still offer 24.04 first. The
    preflight accepts both (`ubuntuVersions` in `agent/internal/preflight`). The distro matrix (`distros.yml`,
    `tools/drills/dr-distros.sh`) boots each release in a virtual machine on its own kernel every night and runs the
    preflight, the firewall across a reboot and the Agent's T1 tests there; it also checks that 22.04 is refused.
  - The kernel canary (`ComputeFailedKernel`) stays.
  - Updates are security-only.
  - Reboots are drained and scheduled by the Agent.
  - Livepatch is optional, with the customer's own token.
- **Firewall:** one nftables table owned by the Agent, active at boot before k3s, proven by a reboot drill. It merges
  ADR 0013's `inet fastploy` and `inet fastploy_access` tables, keeping their hooks and priorities (amends ADR 0013).
- **Volumes have enforced sizes and atomic snapshots.**
  - The **volume filesystem** is XFS made with `reflink=1`, mounted at `/var/lib/fastploy/volumes` before k3s starts.
    Reflink cannot be enabled after `mkfs`, and database branching depends on it
    ([ADR 0033](0033-database-branching.md)).
  - It sits on a block device the customer names in the install command. A device holding a partition table or a
    filesystem signature is refused unless the command also says to wipe it; nothing is detected and formatted on its
    own.
  - Without one, it is a file on the root disk attached as a loop device with direct I/O, sized at install to the
    root's free space less a 20 GiB reserve, and grown online later. XFS cannot shrink. Ubuntu's cloud images are one
    ext4 root, which has no reflink.
  - **Each volume is one sparse image file** on that filesystem, loop-mounted with direct I/O, holding its own XFS.
    The image's size is the volume's size, so no quota is needed, and growing a volume grows its image and its
    filesystem online.
  - **A snapshot is atomic:** the Agent freezes that volume's own filesystem, clones its image with one `FICLONE`,
    and thaws it, all within milliseconds. Only that volume pauses. The copy is crash-consistent, as after a power
    cut, which PostgreSQL, MariaDB and SQLite recover from on start. This also settles how a volume holding a live
    SQLite database is backed up.
  - **Volumes are not overcommitted:** their sizes together fit the filesystem. Snapshots and clones share blocks
    until written, so they are allowed only while at least 20% of the filesystem is physically free, at most 10
    snapshots per volume are kept, and the storage Alerts watch physical use. A full filesystem would fail writes to
    blocks that were shared, including PostgreSQL's recycled WAL.
  - The fsync preflight runs inside a volume image, through both loop layers, against the limits for Control
    Servers.
- **Fastploy's own CSI driver serves every volume,** in place of k3s's local-path provisioner, which has neither sizes
  nor snapshots.
  - It is Go in this repository, part of the Agent's release. It creates, grows, mounts, snapshots, clones and deletes
    the image files above.
  - The standard Kubernetes CSI sidecars connect it, all from the bundle and all per Server: the node driver
    registrar; the provisioner and the snapshotter with `--node-deployment`, so each Server serves its own volumes;
    the resizer; and the snapshot controller with distributed snapshotting, with its CRDs, which k3s does not ship.
  - The driver is `volumes.fastploy.com`, and its one StorageClass `fastploy-local` binds on first use
    (`WaitForFirstConsumer`) and allows expansion.
  - Volumes carry their Server as CSI topology. Snapshot handles name the Server (`<server>/<snapshot>`), because
    Kubernetes keeps no topology on snapshots. The driver refuses to restore a snapshot on any other Server, and the
    control plane pins whatever restores it to that Server.
  - A snapshot restores into another namespace, such as a preview Environment's, through a pre-provisioned
    `VolumeSnapshotContent` that names the same handle. The driver counts references and deletes an image only when
    nothing uses it.
  - Disk usage is reported twice: each volume's size and use, and the filesystem's physical use.

### The network between Servers

Every Server of a Compute reaches every other, wherever it is.

- **The Agent runs a kernel WireGuard mesh** (wgctrl) on `wg0`:
  - the addresses are today's `10.192.0.0/10` plan, on-link;
  - **the MTU is 1,280,** so it works on carrier-grade NAT, mobile and DS-Lite underlays;
  - peers and endpoints arrive over the session and persist on disk, so `wg0` comes up before k3s even when the
    control plane is unreachable;
  - WireGuard handshakes are the health signal.
- **Paths:**
  1. **Same network:** direct, found by a LAN probe.
  2. **One side public:** direct; the Server behind NAT initiates and keeps the mapping open.
  3. **Both behind NAT:** through the Compute's public Server, which forwards between peers (the NAT peers' addresses
     sit under its `AllowedIPs`).
  4. **No public Server at all:** through a Fastploy relay. It runs on its own host, never the control plane's. It is
     keyed by WireGuard public key, rate-limited, with UDP and a TCP/443 fallback, and it never carries etcd.
     pion/ice NAT traversal upgrades relayed pairs to direct paths where NAT allows.
- **Pods route without a second encapsulation.**
  - k3s runs with `--flannel-backend=none`. The Agent writes the CNI chain (bridge, host-local and portmap, all bundled
    with k3s; portmap carries the `hostPort` Traefik listens on) and owns the routes and `AllowedIPs`.
  - The bridge does not masquerade. The Agent's nftables table masquerades only traffic leaving the cluster's
    addresses, so pod addresses survive between Servers.
  - k3s's network policy controller stays on, because preview isolation relies on it
    ([ADR 0012](0012-preview-isolation.md), [ADR 0022](0022-environment-previews.md)).
  - Each Server's pod CIDR comes from the Kubernetes node object and reaches every Agent over the session.
- **Entrances** are the Servers the outside probe reaches. Pods exposed through a NodePort (public databases, with
  `externalTrafficPolicy: Local`) are placed on entrance Servers. A Compute with no reachable Server has no entrance
  until its Fastploy relay also serves as one. The Compute's wildcard record lists only entrances, where ADR 0017
  listed every serving Server. This amends ADR 0009, ADR 0017 and ADR 0018.
- **Removed:** Netmaker, netclient, both patches, the Netmaker container and database, `build-netclient`,
  `netclient-versions.json`, and the managed and existing network modes.

### High availability that follows the number of Servers

The customer adds as many Servers as they want, and Fastploy assigns the roles. etcd needs a majority, so three
Control Servers are the first count that survives losing one.

| Servers | Roles | Losing a Server |
| --- | --- | --- |
| 1 | One Control Server runs everything | Rebuild |
| 2 | 1 Control Server, 1 App Server | Losing the App Server: Apps with replicas continue; databases whose primary was there fail over to the Control Server. Losing the Control Server: running stateless Apps keep serving, but anything writing to a database whose primary was there is down, and nothing changes until the survivor is promoted (below). |
| 3 or more | 3 Control Servers, the rest App Servers | Any one Server: stateless Apps move, PostgreSQL fails over without losing a committed write, and Apps with a volume come back from their last backup (below) |

- **The first Server** starts etcd with `--cluster-init`.
- **Candidates for Control Servers** need direct paths to each other (never a relay), a round trip of at most 50 ms
  between every pair, and a WAL fsync p99 of at most 10 ms. Candidates that fail are refused, with the reason shown.
- **Promotion to three:**
  - members are added one at a time, each waiting until etcd is healthy;
  - the second and third are added back to back, so two members exist only for those minutes;
  - a promoted Server's databases fail over away from it before it is drained.
- **Demotion and removal** go one member at a time, and 3→2 Servers ends at 1 Control Server and 1 App Server.
- **Replacing a failed Control Server.** When a member has been unreachable for 30 minutes, the healthiest App Server
  takes its place, and the dead member is removed. With exactly three Servers there is no App Server to promote: etcd
  keeps quorum on two members, the Compute page says it no longer survives another loss, and adding a Server or the
  lost one returning restores three.
- **Two Servers, survivor promotion.** When the only Control Server is lost, the control plane promotes the App Server
  from the latest etcd snapshot, after fencing the old Server's key.
  - It happens automatically only when the session, the survivor's WireGuard handshakes and an outside probe all agree
    the Control Server is gone; otherwise it is one click.
  - A customer who wants automatic failover adds a third Server. A small one can take the Control Server role only.
- **Lost quorum** with a surviving member uses `k3s server --cluster-reset` on that member's own data. Only when no
  member survives is the latest snapshot restored.
- **Apps:**
  - two or more replicas spread across Servers;
  - a disruption budget only with at least two replicas;
  - readiness probes;
  - an `unreachable` toleration shorter than Kubernetes' 300 s;
  - CoreDNS with two replicas when there are two or more Servers.
- **An App with a volume on a lost Server** restores onto another Server from its last Volume Backup automatically,
  once the Server is declared lost by the same agreement as survivor promotion (session, handshakes and outside
  probe), and the dashboard shows the age of the data. If the lost Server returns, its copy of the volume is kept
  unattached for 7 days and offered for download, never served.

### Data: databases replicate, volumes back up

**Longhorn is removed.** Durability comes from the databases, as on Render, Railway and Northflank.

| Engine | How | Instances |
| --- | --- | --- |
| PostgreSQL | CloudNativePG; the Barman Cloud plugin streams WAL and base backups to object storage (point-in-time recovery) | min(3, Servers) in production. Three: synchronous `ANY 1`, `dataDurability: required`, `failoverQuorum`. Two: `ANY 1`, `preferred`. |
| MariaDB | mariadb-operator, semi-synchronous replication with automatic failover | min(3, Servers) in production |
| Redis | Fastploy-owned manifests: a primary and replicas, with three Sentinels from three Servers on. On failover, Sentinel's `client-reconfig-script` moves the primary label, so the App's hostname (a Service selecting that label) follows it, and Apps need no Sentinel support | min(3, Servers). Two Servers: a replica, promoted with one click, since two Servers cannot hold a Sentinel majority. Asynchronous, so a failover can lose the last writes |
| MySQL, ClickHouse | One instance, logical backups | 1 |
| MongoDB | One instance, logical backups, until an operator supports MongoDB 9 | 1 |

- **Placement.**
  - Synchronous standbys go only on Servers with a direct path to the primary.
  - Non-production Environments default to one instance.
  - Each operator's manifests are in the bundle; the Agent applies them when the Compute's first database of that
    engine is created.
- **Volumes:**
  - every volume gets file-level Volume Backups;
  - volumes move between Servers, local to local;
  - the Agent reports their usage to the storage Alerts;
  - sharing a volume between Apps on the same Server stays; sharing across Servers goes away.
- **The registry stores its layers in object storage,** so losing a Server never loses images.
- **Credentials (amends ADR 0019).**
  - Barman and the registry need standing object-storage credentials, including deletes for retention and garbage
    collection.
  - Each Compute gets its own prefix, under Fastploy Backups or the customer's bucket, with credentials scoped to that
    prefix, rotated by the control plane.
  - The space is metered by listing the prefix daily, which also covers the continuous WAL that ADR 0019 could not
    measure.
- **Snapshots are crash-consistent for every engine,** because each is atomic per volume (above). A database
  restored from one recovers as after a power cut, without its WAL archive. CloudNativePG's own hot snapshots, which
  need the archive, are not used for branching.
- **New PostgreSQL clusters,** including the ones migrated from today's databases, are created with data checksums,
  UTF-8 and the builtin `C.UTF-8` locale. Branches inherit these, and they cannot change after `initdb`.
- **Still to test:**
  - Barman against R2 (checksums, multipart uploads);
  - CloudNativePG bootstrapping from a crash-consistent snapshot without a WAL archive, and mariadb-operator the same;
  - the time to snapshot and clone a 50 GB database, and write latency and fragmentation on a volume with live
    clones;
  - fsync latency through the two loop layers on a single-disk VPS.

### The cluster

- **k3s 1.37 with embedded etcd,** snapshots to object storage, and the token in escrow.
- **Add-ons** are manifests in the bundle that the Agent writes into k3s's manifests directory: cert-manager, the
  registry, the storage driver and its sidecars, the snapshot controller, and the database operators (applied on
  first use, above). Traefik is the one k3s packages, configured by a `HelmChartConfig` in the bundle, so its version
  follows k3s. ServiceLB is disabled.
- **Versions at the start,** the latest stable on 2026-11-24, then kept current under
  [ADR 0029](0029-engineering-workflow.md): k3s 1.37.2, CloudNativePG 1.30.2 with the Barman Cloud plugin 0.16,
  mariadb-operator 26.10, cert-manager 1.21.3, the registry 3.1, the snapshot controller and snapshotter 8.7, the
  provisioner 6.4, the resizer 2.3, the node driver registrar 2.18 and the liveness probe 2.20.
- **Ingress stays on Ingress resources and Traefik's CRDs** (Middleware, `IngressRouteTCP`, `TLSStore`) until
  Traefik's Gateway API support covers TCP and those features.
- **Fixed at creation:** the list under "Must be right before the owner's Servers are rebuilt" below.

### Rebuilding a Compute

A **Rebuild** keeps the Compute and every row that hangs off it:

- Domains, backup policies and their recovery keys, the label, and ACME delegations.

It installs fresh Servers, then:

- redeploys every App from the control plane's state;
- restores data from the latest backups.

It is the recovery for a one-Server Compute and for any Compute whose Control Servers are all lost. etcd snapshots
restore a cluster in place, as described above. A Compute is never deleted to rebuild it: deleting cascades to its
backup policies and recovery keys.

### What changes in the product

- **Replicated volumes go away.** Volume Apps such as WordPress, Nextcloud, Gitea, n8n and Uptime Kuma move from
  surviving a Server's loss to recovering from their last backup. The dashboard says so.
- **Backups made before the change cannot be restored afterwards:** existing Longhorn Volume Backups and Fastploy's
  physical PostgreSQL chains (`src/server/backups/postgres-physical-*`). The logical backups can.
- **PostgreSQL moves to CloudNativePG's model.** The Fastploy image, its `/var/lib/fp-postgres` data path, the
  superuser model, extensions, `postgres-exec`, the pooler and db-tools are rebuilt on CloudNativePG. CloudNativePG
  owns `hba_file` and `archive_*`. Apps keep their hostnames, mapped to the `-rw` Service.
- **MariaDB:** the TLS gate and certificate reload of ADR 0018 move onto mariadb-operator. Users and grants become its
  resources.
- **Removed from the control plane:**
  - `Compute.topology` and `networkMode`;
  - the Longhorn maintenance step and the `VOLUME_UNHEALTHY` Alert;
  - the Longhorn volume move;
  - the Longhorn parts of decommissioning.

### Metrics

Unchanged ([ADR 0027](0027-usage-history.md)), with the Agent adding volume usage.

## Must be right before the owner's Servers are rebuilt

These are fixed at install, and this is the one list of them:

- IPv4 only, and k3s's default pod and service CIDRs;
- `wg0` addressing and its 1,280 MTU;
- `--flannel-backend=none` and the CNI chain;
- node names equal to the Server's name;
- etcd from the first Server;
- key identity and the sealed server token on every Server;
- the hello and capabilities;
- the volume filesystem: XFS with reflink, on a named device or a loop file, and how it grows;
- one image file per volume with its own filesystem, and the snapshot handle format;
- the CSI driver name and the StorageClass with its parameters, which existing volumes keep;
- PostgreSQL's `initdb` choices: data checksums, UTF-8 and the `C.UTF-8` builtin locale.

These land later without migration:

- the Fastploy relay for Computes with no public Server, and NAT traversal;
- the MariaDB and Redis high availability;
- the registry on object storage.

## Order

1. **The Agent:** hello and capabilities, key identity, signed self-update over HTTPS with rollback, and the Go
   installer, driven by tests against the TypeScript server.
2. **The mesh:** LAN, direct and hub paths, the Agent-owned pod routing, MTU 1,280.
3. **The cluster:** etcd with escrowed snapshots, promotion and demotion, survivor promotion, the volume filesystem
   with reflink, and the Fastploy CSI driver with its image files, snapshots and clones.
4. **Data:** CloudNativePG with migration from today's PostgreSQL, file-level Volume Backups, local moves, volume
   usage, and a drill that clones a database from a volume snapshot.
5. **Rebuild a Compute.**
6. **Drills,** against a non-production control plane:
   - Servers: `test-bed-2` and short-lived VMs on the owner's Proxmox host `pve-01`. They are behind the
     owner's home NAT, which exercises the NAT paths, at no rental cost.
   - Before anything on `test-bed-2` is wiped:
     - every Longhorn volume has a replica on `test-bed-1`;
     - every database's logical backup has been restored into its new engine and checked.
   - Drills:
     - a reboot with the control plane down;
     - a dropped session;
     - large transfers across Servers;
     - NAT-to-public and NAT-to-NAT;
     - Agent update and rollback;
     - a firewall reboot;
     - promotion from one to three Control Servers and back;
     - survivor promotion;
     - a PostgreSQL failover;
     - a preview pod failing to reach a production pod, on the same Server and across Servers;
     - snapshot and clone of a database under write load, and a clone restored into another namespace;
     - a Rebuild from backups.
7. **Fable's end-to-end review** of the installation, the migration and the runbook ([ADR 0029](0029-engineering-workflow.md)).
8. **Move `internal-compute`:**
   1. Stop its Apps and take final logical backups of every database.
   2. Rebuild onto `test-bed-2`, restore every database through `database-restore.service.ts` into its new engine,
      and check roles, extensions and `pg_cron` jobs.
   3. Copy every other volume's files across with `rsync --checksum` over SSH between the two Servers, which share
      the owner's network, from each Longhorn volume's mount on `test-bed-1` into its new volume on
      `test-bed-2`, with the Apps stopped.
   4. Verify every App.
   5. Only then wipe `test-bed-1` and join it.

   The rollback until the last step is the untouched `test-bed-1`, the previous release and the control-plane
   backup, which is why today's Agent routes stay until the last step. Redis data is copied key by key or accepted as
   lost. MongoDB 9 stays a single instance. After the move, the protocol freezes.

## Deferred

- Gateway API.
- Traefik pinned apart from k3s.
- The registry CA from cert-manager.
- HTTP/2 in the tunnel.
- Several gateways ([ADR 0030](0030-multiple-instances.md)).

## Consequences

**Gains**
- One Agent, one session, one protocol, one version and one installer.
- Every Server connects, public, on a LAN or behind NAT.
- High availability grows with the number of Servers, and two-Server Computes get a fenced survivor promotion.
- Server identities are keys, revocation is immediate, and a lost Control Server is recoverable by design.
- The patched mesh and Longhorn, the two most fragile parts, are gone.

**Costs**
- Fastploy owns its mesh, hub forwarding, NAT traversal and a relay host.
- Fastploy runs two database operators and its own Redis manifests.
- Fastploy owns a CSI driver, and the snapshot controller and the CSI sidecars join the bundle.
- Every volume is a loop-mounted image, a second filesystem layer; on a single-disk VPS, a third. The drills measure
  what that costs.
- Volume Apps lose Server-loss survival.
- Older backups of volumes and physical PostgreSQL chains are not restorable.
- About 12,900 lines of Longhorn handling and the mesh code are deleted, and the database, volume and network features
  are rebuilt on top of [ADR 0028](0028-api-server-and-spa.md).

**Not chosen**
- **A Fastploy-hosted etcd witness for two-Server Computes.**
  - k3s has no witness role, so Fastploy would hold each cluster's server token and CA keys.
  - Each witness would cost an etcd per Compute on the control-plane host and make that host a quorum member of every
    cluster.
  - Every write would cross the WAN.
- **NetBird:** self-hosted it is a single account, high availability needs a commercial licence, and its releases
  still break.
- **Tailscale, headscale and k3s `--vpn-auth`:** one tailnet per instance, experimental, and no embedded etcd.
- **Nebula:** a CA, lighthouse and relay per customer.
- **Flannel host-gw over `wg0`:** documented for layer 2 only.
- **k3s's local-path provisioner:** no sizes, snapshots or clones.
- **A directory per volume with XFS project quotas, snapshotted by reflink-copying the directory:** the copy goes
  file by file while files change, so it is not a point-in-time image, and freezing to fix that would freeze every
  volume on the Server. Only PostgreSQL in backup mode with its WAL archive could use it, and MariaDB not at all.
- **OpenEBS LVM LocalPV and TopoLVM:** their snapshots need an LVM thin pool on a raw block device, which the
  file-backed fallback cannot give well, and they are external components.
- **ZFS:** its cache competes with the databases for memory on small Servers, and it would be a second filesystem to
  operate next to the root's.
- **Talos:** it wipes the OS, has no SSH, and needs a licence for its discovery.
- **RKE2:** 4 GB minimum.
- **Cilium:** too heavy.
- **mTLS:** TLS ends at Cloudflare.
- **A metrics agent or time-series database:** [ADR 0027](0027-usage-history.md).

## Sources

- k3s embedded etcd: https://docs.k3s.io/datastore/ha-embedded
- k3s backup and restore: https://docs.k3s.io/datastore/backup-restore
- k3s server roles: https://docs.k3s.io/installation/server-roles
- k3s basic network options: https://docs.k3s.io/networking/basic-network-options
- k3s distributed and multicloud networking: https://docs.k3s.io/networking/distributed-multicloud
- etcd tuning: https://etcd.io/docs/v3.6/tuning/
- Longhorn 1.13 best practices: https://longhorn.io/docs/1.13.0/best-practices/
- NetBird self-hosted, enterprise: https://docs.netbird.io/selfhosted/enterprise
- NetBird `sharedsock`: https://pkg.go.dev/github.com/netbirdio/netbird/sharedsock
- Firezone, "Nothing on the wire but WireGuard": https://www.firezone.dev/blog/nothing-on-the-wire-but-wireguard
- pion/ice releases: https://github.com/pion/ice/releases
- CloudNativePG releases: https://github.com/cloudnative-pg/cloudnative-pg/releases
- CloudNativePG Barman Cloud plugin: https://github.com/cloudnative-pg/plugin-barman-cloud/releases
- CloudNativePG backups on volume snapshots: https://cloudnative-pg.io/docs/1.30/appendixes/backup_volumesnapshot
- CloudNativePG recovery: https://cloudnative-pg.io/docs/1.30/recovery
- Kubernetes CSI sidecars: https://kubernetes-csi.github.io/docs/sidecar-containers.html
- Kubernetes volume snapshots: https://kubernetes.io/docs/concepts/storage/volume-snapshots/
- external-snapshotter: https://github.com/kubernetes-csi/external-snapshotter
- mariadb-operator physical backups: https://mariadb.com/docs/tools/mariadb-enterprise-operator/backup-and-restore/physical_backup
- mariadb-operator replication: https://github.com/mariadb-operator/mariadb-operator/blob/main/docs/replication.md
- Valkey migration: https://valkey.io/topics/migration/
- Render PostgreSQL high availability: https://render.com/docs/postgresql-high-availability
- Railway PostgreSQL HA: https://docs.railway.com/databases/postgresql-ha
- Northflank high availability: https://northflank.com/docs/v1/application/databases-and-persistence/configure-addons-for-high-availability
- Cloudflare mTLS: https://developers.cloudflare.com/ssl/client-certificates/enable-mtls/
- Cloudflare WebSockets: https://developers.cloudflare.com/network/websockets/
