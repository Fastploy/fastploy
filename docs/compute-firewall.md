# Compute infrastructure firewall

A Server of Fastploy's own runtime ([ADR 0034](adr/0034-fastploy-runtime.md), "The network") has one nftables table,
`inet fastploy`, owned by its Agent (`agent/internal/firewall`). It replaces generation 1's two tables, the installer's
port protection and the lockdown's `inet fastploy_access` ([Server security](server-security.md#firewall)), and keeps
their hooks and priorities. Generation 1 Servers keep those two tables, rendered by the installer and by
`agent/internal/hostpolicy`.

## The table

The Agent renders the whole table from its state, `/etc/fastploy/firewall.json` (the fenced flag, the last security
state the control plane sent, and the mesh document's container subnet and hub forwarding), into `/etc/fastploy/firewall.nft`, and loads it with `nft -c -f` and then `nft -f`. The
file creates the table if it is missing, empties it, deletes the chains the new state may not have, and declares
everything again, so each load replaces the table in one transaction or leaves the live rules as they were. Named
counters and the sets it refills are kept, so drops counted since the last security report survive a change. Every
change goes this way, at install, at boot, for a new security state or for fencing; none restarts a unit. The state
is written only after the table loaded, and the file only holds what is live.

- **`protect_host`**, `prerouting` priority -310, before connection tracking. The outside probe's datagram (UDP 51820
  starting with `FPPROBE1`) is logged to NFLOG group 5182, at most 10 a minute from each sender (a meter per source
  address, `probes4` and `probes6`), and dropped before WireGuard sees it. The table keeps no private port of its own:
  Fastploy's ports are public (80, 443, UDP 51820) or listen on no public address.
- **`protect_ports`**, `prerouting` priority -160, after connection tracking and before the lockdown and destination
  NAT. Past the mesh and the Server's own containers, it accepts every packet in a connection's reply direction, then
  on a fenced Server drops the fenced ports; a connection opened from outside is dropped whatever its state, so fencing
  cuts the ones already open too. There is no public port range any more (ADR 0034 decision 5): an App public port's
  public port is a destination NAT rule of the Agent's `ip fastploy_ports` table ([Agent protocol](agent-protocol.md),
  "TCP and UDP ports"), and the lockdown decides who reaches it, as any other port a rule opens.
- **`inbound`** and **`blocks`**, the lockdown's chains, exactly as generation 1's `inet fastploy_access` holds them
  ([Server security](server-security.md#firewall)), present only while a lockdown runs. The trusted interfaces are
  `lo`, `wg0` and `tailscale0`, and the Server's containers as below. The control plane opens UDP 51820 for `wg0` as a
  locked rule.
- **The container subnet set**, `container_subnets`, holds the Compute's container network, `10.42.0.0/16`, in which
  every Server's container subnet is allocated. Containers are trusted, in `protect_ports` and in `inbound`, only from
  that set and only on their own routed veths, whose host ends the Agent names `fpc<id>` (`iifname "fpc*" ip saddr
  @container_subnets accept`): a packet from the internet with a container's address is any visitor's. `inbound`
  trusts them only to the Server's own address in that network (`ip daddr @container_subnets` too), where its resolver
  and registry listen; to the Server's public address a container is a visitor, and the lockdown's rules decide.
- **`protect_containers`**, `prerouting` priority -300, before connection tracking: a packet from a container's veth
  whose source the routing table would not send back out of that veth (`fib saddr . iif oif missing`) is spoofed and
  dropped, so a container sends only from its own address; IPv6 from a container is dropped too.
- **`forward`**, `forward` priority -10. TCP connections are clamped to the route's MTU, so wg0's and the veths' 1,280
  bytes hold over a 1,340-byte underlay without fragments. A packet that came in on `wg0` and would leave on `wg0` is
  accepted only when its source and destination are a pair in `hub_forward`, which holds the mesh document's
  `self.forward` on the hub and nothing elsewhere, so no peer uses a Server as a router it was not made. Containers
  are reached from outside their Server only over `wg0`, from another container, or through a destination NAT rule
  (`ct status dnat`); traffic from Docker's bridges (`docker0`, `br-*`) never reaches them.
- **`container_nat`**, `postrouting` at `srcnat`. A container's traffic is masqueraded only when it leaves the Compute
  (`ip saddr 10.42.0.0/16 ip daddr != 10.42.0.0/16 oifname != "wg0"`), keeping its source ports; over `wg0` and to
  other containers it keeps its own address. A packet marked `0x4000` (`firewall.HairpinMark`, set by the destination
  NAT of a virtual address whose endpoint may be the sender) takes the Server's first container address, fp0's,
  so a container reaching itself through a virtual address gets its reply back through the host.
- **Private addresses** are not this table's: the Agent keeps them in its own table, `ip fastploy_vip`, which this
  table's changes never touch ([Agent protocol](agent-protocol.md), "Private addresses and names"). Its destination NAT
  marks a container reaching itself `0x4000`, which `container_nat` above serves.
- **Traffic rules** are not this table's either: the Agent's `ip fastploy_policy`, loaded with `ip fastploy_vip`, drops
  what an App's rules refuse and anything crossing Environments, on the sending and the receiving Server ([Agent
  protocol](agent-protocol.md), "Isolation and Traffic rules"). This table's accepts never override its drops.
- **Docker**: an accept in this table cannot override another table's drop, and Docker's iptables `FORWARD` chain
  drops what it does not know. On a Server running Docker the Agent puts its accepts (`-i fpc+`, `-o fpc+`, and `-i
  wg0 -o wg0`, commented `fastploy`) first in Docker's `DOCKER-USER` chain, or in `FORWARD` itself when its policy is
  `DROP` and `DOCKER-USER` is absent, and checks them every 10 seconds, so a Docker restart that rewrites its rules
  gets them back. Install step 9's uninstall removes them.
- **The fenced profile**: a Server the control plane refuses as `fenced` also drops, in `protect_ports`,
  web traffic (TCP 80 and 443, UDP 443) and the public database ports (TCP 5432, 6379, 6543 and 27017) on every
  interface but the mesh and the containers' veths, and, in `forward`, every translated packet (an App public port's)
  that arrives on neither `wg0` nor a container's veth. Its outbound connections, the Agent's
  session among them, go on. Only uninstalling clears it.

The mesh sets the container subnet and the forwarding through `fastploy-agent --mesh-network`, a transient unit
outside the Agent's sandbox (as `--fence` and `--apply-security` run), whenever the firewall's state does not hold its
document's, so a table rebuilt without them gets them back.

Every change holds an exclusive lock, `/etc/fastploy/firewall.lock`, from reading the state to loading the table, so
the security work's and the fencing's transient units never undo each other's change. The state is written, and
flushed to the disk with its directory, before its table loads, and put back if nft refuses or fails to load it: a
crash between the two boots the new state, so a fence is never lost.

## A damaged state

A disk error can damage `/etc/fastploy/firewall.json` all the same. The boot, the running Agent and
`fastploy-agent repair` then each go on without it (`firewall/rebuild.go`): they keep a copy as
`/etc/fastploy/firewall.json.damaged` for a person to read, and write a lockdown the Agent builds by itself in its
place.

- It opens only what OpenSSH listens on (`sshd -T`; 22 when it does not say), to anyone, and UDP 51820 for `wg0`. The
  rule that limited who reaches SSH is lost with the file, and OpenSSH still checks every sign-in; without it, an
  operator could not reach a Server whose control plane is away too. The mesh, the containers and Tailscale stay
  trusted, and the Agent's session is an outbound connection, which no lockdown touches.
- Everything else stays closed, web traffic and App public ports included: what a fence, a blocked visitor or a rule's
  source had closed cannot be known, and the lockdown never opens it. The container network comes from the mesh
  document, when that can be read.
- Rules that are still live are the ones the control plane sent last. The running Agent leaves them alone and only
  replaces the file.
- The Agent's next hello names the state as lost ([Agent protocol](agent-protocol.md), "A document the Server lost"),
  at most 5 seconds later, and the control plane sends its rules at once. With the control plane away, the Server keeps
  the rebuilt lockdown until it answers.

A state that is missing at boot is rebuilt in the same way. `fastploy-agent firewall check` accepts the rebuilt lockdown
once it is live, so containerd and the Apps start under it, and never before it.

## Keeping the rules live

After each load the Agent lists the table (`nft -s -t list table inet fastploy`, without counters and set elements) and
keeps the listing as `/etc/fastploy/firewall.live`. Every 10 seconds the running Agent lists the live table again and,
when it is gone or differs, loads it from the state: after `nft flush ruleset`, a rule changed by hand, or a boot whose
load failed. Elements added to or removed from a set by hand are not noticed. When the table cannot be loaded, and when
it works again after that, the Agent sends a security report at once, so the control plane shows it
([Server security](server-security.md#firewall)). A Server without `/etc/fastploy/firewall.json` is left alone.

## Units

- `fastploy-firewall.service`, a oneshot ordered `Before=network-pre.target fastploy-containerd.service`, runs
  `fastploy-agent boot firewall`, which loads the table from the state with the control plane unreachable. A load that
  hangs fails after a minute, so it does not hold up the Agent and the proxy, which start after it. The install writes
  no drop-in into any other unit.
- Fastploy's containerd never starts without the port protection: its unit first runs `fastploy-agent firewall check`,
  which fails unless the live table is the one the Agent loaded last, and systemd tries again every 5 seconds. Each try
  starts the firewall's unit again while it is not active. So a boot whose load failed starts no App until the rules are
  live, loaded by that unit or by the Agent, and every App then, with nobody acting. The unit does not `Requires=` the
  firewall's: systemd never starts a unit again whose requirement failed at boot, and stops it with its requirement. A
  firewall unit that restarts, stops or fails later leaves containerd and the Apps running.
- `fastploy-agent firewall install` is what install step 5 and its repair run first: it is safe to run again, and a
  second run changes nothing. Its table has no lockdown until the Agent applies the control plane's, so the step ends only once
  the live rules hold it. `fastploy-agent firewall uninstall` reverses it; stop Fastploy's containerd first.
- The security work's `--apply-security` and the fencing's `--fence` run as transient units outside the Agent's
  sandbox.

## Coexisting with the system's nftables

Ubuntu and Debian package nftables with a global `flush ruleset` in `/etc/nftables.conf` and in the service stop
command. Reloading that default after the Server is up removes both Fastploy's protection and other owners' rules. Applying Fastploy's rules afterward leaves a protection gap. The install makes the default service
coexist with those independent rule owners:

- When `/etc/nftables.conf` still matches its installed package checksum, save the original under `/etc/fastploy` and
  remove only its global flush statement. Its empty default filter chains remain.
- Preserve a custom configuration that already uses table-scoped rules. Inspect literal absolute include paths and
  globs recursively, rejecting global flushes in included files too. Relative paths, escaped include filenames,
  character-class globs, variable include expressions and include chains deeper than 32 levels are rejected with an
  operator-facing error; use literal absolute paths or simple `*`/`?` globs. Refuse a customized global-flush
  configuration before changing live rules; operators must scope that policy to its own tables. This avoids guessing
  which policy may be discarded.
- Override the nftables service's start and reload with `fastploy-agent boot nftables`, which checks the current
  include tree on every invocation, then loads `/etc/nftables.conf` followed by `/etc/fastploy/firewall.nft` in one
  atomic nft transaction (`/etc/fastploy/nftables-system.nft`). Clear the vendor service's destructive stop command.

The check refuses global flushes added to custom includes after installation, before submitting any live rule change.
Do not run `nft flush ruleset` manually on a working Compute: its Servers' private ports are open until the Agent puts
the rules back, within about 10 seconds, and other owners' rules do not come back. Root-level commands can deliberately
remove any firewall.
Scope operator changes to operator-owned tables. The service override does not rewrite policy files after
installation.

Uninstall removes the table, its unit, the `nftables.service` drop-in and its directory if left empty, without flushing other
tables. It restores the saved distro configuration only if the scoped file has not been edited since installation, and
forgets the saved copy either way, so a later install scopes the packaged file again. Later operator edits remain
intact.

## Verification

- **Go unit tests** (`agent/internal/firewall`): golden files of the rendered table in each profile
  (`testdata/*.nft`; `go test ./internal/firewall -run Golden -update` rewrites them after a deliberate change), the
  check, load and keep order, idempotent install, uninstall and the include check.
- **T1** (`go test -tags integration`, the go-integration job): the rendered table loaded into network namespaces
  with real traffic: a container subnet address
  from the internet not trusted, the lockdown and App public ports, the lockdown for the Server's own containers, the
  fenced profile, the probe's datagram, a
  load into an empty kernel, and rules flushed or changed by hand that the Agent puts back. Package `install`'s test
  starts the real units under systemd while the firewall, the mesh and the volume filesystem cannot load: containerd
  waits, and all of them recover; then it restarts, fails and stops the firewall's unit under a running containerd.
- **The container proof**: `bash tools/verify/verify-compute-firewall-persistence.sh` with Docker and Go. It builds the
  Agent for Linux and drives its subcommands in one disposable container from the official Ubuntu 26.04 image, pinned
  by digest: install and repair, the lockdown through `--apply-security`, the fenced profile, no unit restarted by a
  rule change, the generated systemd units, nftables.service's start and reload, failed-reload atomicity, an
  empty-kernel boot, unrelated-table preservation, custom-policy and nested-flush rejection, and uninstall with
  conditional restoration and a reinstall. It does not run a systemd PID 1 or reboot a Server.
- **DR-6** (`tools/drills/dr-6-firewall-reboot.sh`, T4): a bare test-bed Server rebooted with the control plane down
  comes up with the table loaded before `fastploy-containerd.service` starts, a port its lockdown opens no rule for
  refused from outside `wg0`.
