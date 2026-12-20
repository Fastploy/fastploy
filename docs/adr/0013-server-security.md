# ADR 0013: Fastploy secures the operating system of every Server

Status: Accepted. Parts 1 to 4 are built; Livepatch (part 5) is not. The desired state is identified by
a revision, a hash of the state, rather than a stored generation, and the firewall also opens the ports
public databases listen on ([ADR 0018](0018-public-databases.md)). [Server security](../server-security.md)
describes what runs.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): the firewall table orders before the container
runtime instead of k3s, and the security report lists the runtime's programs.

Amended 2026-12-20: the Server terminal (part 4) is removed, with its sessions, recordings and switch. A shell in
an App's running container, opened from the App, covers what people needed it for; the host itself is reached over
SSH or Tailscale SSH.

## Problem and evidence

Customers bring their own Servers, and most of them connect Servers precisely because they do not want to
run them. Fastploy already owns the layer above the operating system: Fastploy OS (k3s, Longhorn,
cert-manager), the Agents, the private network, and an nftables table that protects the cluster's private
ports. The operating system itself was nobody's job. Enrolling the first production Compute in September
2026 showed what that means in practice: public SSH with password login on, no firewall, a cloud-init
drop-in that re-enables password authentication, and no view of pending security updates. Locking the two
Servers down took an hour of manual work over SSH that every customer would have to repeat, and that no one
would repeat after the next package update.

## Decision

Fastploy takes responsibility for the operating system of every Server it manages, in five parts that ship
in this order.

1. **Security report.** The Server Agent reports what it sees on the Server; the control plane scans each
   Server's public address from outside; a pure function turns both into findings with a severity, an
   explanation, and the fix Fastploy offers.
2. **Lockdown and firewall.** A per-Compute lockdown profile (Off, Standard, Strict) and firewall rules the
   Organization edits in the UI. The Server Agent applies both as desired state.
3. **System updates.** Security updates install automatically every day. Fastploy restarts Servers that need
   it inside a weekly window the Organization picks, one Server at a time, moving Apps off first.
4. **Server terminal.** A browser terminal to the host, through the Server Agent's outbound connection, after
   a fresh two-factor code and a reason, recorded.
5. **Livepatch.** Optional kernel patching without restarts through Ubuntu Pro.

Scanning App images for vulnerabilities is out of scope.

### The Server Agent stays the only path, and it only runs fixed actions

Every part reuses the Server Agent's outbound HTTPS connection (ADR 0005). Nothing opens an inbound port,
and the control plane never sends a shell command. The Agent receives typed desired state (a profile, a
list of firewall rules, an update policy) and typed operations (collect a report, install updates,
restart), and each is implemented in Go on the Server. The terminal is the one free-form shell, and a
person opens it after two-factor verification.

The Agent's own systemd unit is sandboxed (`ProtectHome`, `PrivateTmp`, `NoNewPrivileges`). Work that needs
the whole host runs as a transient systemd unit started with `systemd-run`: the security report reads home
directories for SSH keys, package installs must survive an Agent restart, and a terminal must behave like a
normal root login (`sudo` refuses to run under `NoNewPrivileges`). The sandbox therefore keeps protecting
the long-running, network-facing process, and each privileged action is visible in the journal under its
own unit name.

### Desired state for settings, operations for one-off work

Lockdown and firewall are desired state. A Compute has one security generation, raised by any change to its
profile or firewall rules. The Agent fetches the state when the generation changes, applies it, and reports
the generation it applied; the UI shows "Applying" until they match. Re-applying after a drift raises the
generation too. Desired state survives restarts and needs no queue.

Installing updates and restarting are operations: rows with a lease, a result, and the tail of their
output. A restart is complete when the Agent reports a new boot ID.

The Agent long-polls one endpoint for both, so a terminal or an operation starts within a second rather
than at the next ten-second poll.

### Findings are computed, not stored

The report and the outside scan are stored as facts. Findings are derived by one pure function that the
Security tab and the Alert checks share, so a rule changes in one place, and fixing the facts resolves the
finding and its Alert on the next report.

### The firewall filters traffic addressed to the Server, before Kubernetes rewrites it

Rules live in their own nftables table, `inet fastploy_access`, next to the existing `inet fastploy` table,
which still protects the cluster's private ports whatever the profile. The chain hooks `prerouting` at
priority -150: after connection tracking (-200), so replies to the Server's own connections pass, and
before destination NAT (-100), so App Port Exposures and web traffic are filtered on the port the visitor
used. Only traffic addressed to the Server itself (`fib daddr type local`) is filtered; the private network,
the pod network, loopback, and `tailscale0` are trusted. Web traffic (80, 443), the private network's
WireGuard port (51821), DHCP replies, ICMP, and every App Port Exposure are always open, and the UI shows
them as locked rules. One App may publish a number over TCP and UDP both (`AppPortExposure` is unique on
`computeId, externalPort, protocol`); Kubernetes gives a NodePort number to one Service, so Fastploy refuses
the number to every other App of the Compute, over either protocol. TCP and UDP of one number are two rules,
and the desired rules are deduplicated by protocol, ports and source, never by port alone.

### Restarts reuse the drain Fastploy already has

A restart moves Apps off the Server with the eviction logic of Server removal, without the Longhorn drain:
the Server comes back, and its volume copies resynchronise. The run waits for the Server to be Ready and
for every attached volume to be healthy before it moves on. A one-Server Compute restarts in place, only
inside its window, and its owners and admins get an email the day before.

### Fastploy chooses each Server's kernel, and checks it before Apps return

Added 2026-11-08, after Ubuntu's 7.0.0-42 kernel made gosu hang in every database container while the Servers
looked healthy, and a restart window put a Server on it. GRUB's default, the newest kernel, made every restart
and every unplanned reboot a fleet-wide test of whatever Ubuntu shipped last.

The Agent now pins the boot default to a kernel that worked and tries a new one for a single boot with
`grub-reboot`. After a restart, a pod on the Server drops privileges with gosu before it takes Apps again. A
Server that fails goes back to its earlier kernel; when it passes there, the kernel is recorded as failed for
its Compute. The first Server to meet a broken kernel is the canary for its Compute, with no approval step and
no list someone has to keep: a release-gated kernel list would hold back security fixes on every flavour the
canary does not run. It is not the canary for other Computes: what a customer's Server reports can be wrong, and
must not keep another customer's Servers off a security fix. Fastploy skips a kernel on every Compute only once a
migration adds it to `FailedKernel`. The check covers what broke; a kernel that breaks something else is caught by
the Alerts that follow.

## Consequences

- The control plane was already root on every Server, since it can ship a new Agent binary. These features
  make that power visible and audited rather than new: every change asks the Organization's owner or admin,
  terminal sessions need two-factor verification and are recorded, and each Server's history lists what
  Fastploy did on it.
- Customers remain root on their own Servers. Fastploy reports changes it did not make ("changed since
  lockdown") and offers Re-apply; it never reverts a customer's change silently.
- A Server must run a Server Agent recent enough to report; older Agents show "Update the Server Agent" and
  receive the new version through managed maintenance.
- The outside scan only reaches TCP. UDP exposure is inferred from the Agent's list of listening sockets.
