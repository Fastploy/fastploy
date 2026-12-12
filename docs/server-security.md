# Server security

Fastploy watches the operating system of every Server it manages, locks it down, and shows what needs
fixing on the Compute's **Security** tab. The design is in [ADR 0013](adr/0013-server-security.md). This page
covers the security report, the outside scan, the lockdown, the firewall, system updates and the Server
terminal.

## What the Agent reports

The Agent sends a security report when it starts, every six hours, within seconds of someone
choosing **Check now**, and right after it applies a lockdown or firewall change, so findings never
describe the firewall it replaced. It collects the report by running its own binary with `--security-report` as a
transient systemd unit (`fastploy-security-report-*`), because its sandboxed service cannot read home
directories. Collection only reads; the one exception is creating OpenSSH's empty runtime directory
`/run/sshd`, without which `sshd -T` refuses to print its settings on a socket-activated Server.

| Part | Source |
| --- | --- |
| Operating system and kernel | `/etc/os-release`, `/proc/sys/kernel/osrelease`, `/boot/vmlinuz-*` |
| Pending updates | `apt-get -s upgrade --with-new-pkgs`, without taking apt's lock; a package counts as a security update when any origin of its new version is a security pocket |
| Automatic updates | `unattended-upgrades` installed, and `APT::Periodic::Update-Package-Lists` and `Unattended-Upgrade` both on |
| Restart needed | `/var/run/reboot-required` and its package list, and a newer installed kernel |
| SSH | `sshd -T`, the effective settings after every drop-in, and whether `ssh.socket` or the service runs |
| Accounts | `/etc/passwd`, `/etc/shadow` (only whether a password is set, never the hash), `/etc/group`, and the number of keys in each account's `authorized_keys` |
| Listening programs | `ss -H -l -n -p -t -u`, classified as public (every address or a public one), private (RFC 1918, Tailscale's 100.64.0.0/10, unique-local, link-local) or local |
| Firewall | `nft list tables` and `ufw status` |
| Kernel settings | The values the Standard lockdown applies, read from `/proc/sys` |
| Sign-ins | The newest 50 of the last 30 days, merged from the journal (`journalctl --grep`: sshd's and sshd-session's `Accepted …` lines, with the key's fingerprint, and tailscaled's `handling new SSH connection` lines, with the tailnet identity) and the binary records of `/var/log/wtmp` and `/var/log/wtmp.1`. A wtmp record within two minutes of a journal line for the same account and address is that sign-in; one the journal does not explain is a console sign-in (no address) or "a remote sign-in" whose method is gone |
| SSH keys | Every key in the files `sshd -T`'s `authorizedkeysfile` names (OpenSSH's default without it, `%h`, `%u`, `%U` expanded), for every account with a login shell: type, SHA256 fingerprint, comment, options (`from=`, `command=`) and file; at most 500, and a count of lines OpenSSH cannot read |
| Other | Clock synchronization, system disk usage, failed systemd units (services only: a scope, such as an SSH login's `session-c1.scope`, is ignored), and the modes of `/etc/passwd`, `/etc/shadow`, `/etc/group` and `/etc/ssh/sshd_config` |

A part that cannot be read is listed in the report's `errors` and shown as a finding, so a gap never passes
as clean. The report's schema is versioned (`SchemaVersion` in `agent/internal/hostsecurity/report.go`,
`serverSecurityReportZodModel` on the control plane), and the control plane rejects a report of another
version.

Sign-ins and SSH keys are optional fields of the same schema; the Security tab shows "Update the Server Agent"
for a Server whose report has neither.

## The outside scan

The control plane connects to each Server's public IPv4 address (the one Cloudflare saw at enrollment, once the
reachability probe proved it reaches the Server; a Server behind NAT is not scanned) on 71 common service ports
(`COMMON_TCP_PORTS` in `exposure-scan.service.ts`), the ports Fastploy opens on purpose, every App public port of the Compute, and every TCP port the Server reported
listening on publicly. It scans each Server every six hours, after **Check now**, and after the Server applies a lockdown or
firewall change, at most five Servers a minute. UDP cannot be scanned reliably from outside; a public UDP listener counts as open while the Server
has no firewall.

Web traffic (80, 443), the ports public databases listen on and App public ports are expected to be
open. SSH (22) is reported on its own, with low severity. Each scan
also stores which of the open ports Fastploy meant to open at that moment (`intendedOpenTcpPorts`): a scan
stays the latest for up to six hours, and a public database deleted meanwhile, such as with its Project, has
its port closed but still listed as open until the next scan. Those ports are not findings.

Each probe ends one of three ways: the port accepts the connection (open), refuses it (closed: the Server
answered that nothing listens there), or gives no answer within the timeout (silent). A refusal is not
reliable proof: some providers drop the Server's refusal on the way out (Hostinger does, so every closed port
there is silent). The scan therefore counts only ports that should answer: those Fastploy itself serves, and a
rule's port only while the Server reports a program listening on it. Such a port that stays silent is dropped
before it reaches the Server, almost always by the hosting provider's firewall. The scan tries such a port once more with a longer timeout, so one lost packet raises nothing, and
stores those that stay silent as `blockedTcpPorts`. It counts them only while the Server's Agent has been
heard from in the last two minutes, because every port is silent while a Server is down, and only for scans
taken while the firewall revision is the one the Server applied, like every scan. The ports are web traffic
(80, 443), App public ports, the ports public databases
listen on, and, while a lockdown runs, the ports of rules open to anyone where a program listens. A rule
limited to some addresses is skipped, since the scan does not come from them, and so is UDP. A rule that opens
SSH while OpenSSH is off raises nothing. A port Fastploy stops opening drops out of the finding at once.

## Findings, score and Alerts

`findSecurityIssues` in `src/shared/utils/server-security-findings.utils.ts` turns the latest report and scan
into findings. It is a pure function shared by the Security tab and the Alert checks, so nothing about a
finding is stored. Each finding has a stable id, a severity, what it means, and how to fix it.

A Server's score starts at 100 and loses 30 per critical, 12 per high, 5 per medium and 1 per low finding.
Any critical finding makes the Server **At risk**; a high or medium one **Needs attention**; otherwise it is
**Protected**. The Compute shows its weakest Server's score.

"The firewall isn't protecting this Server" is critical: the lockdown's rules are not loaded, by the Server's report or
because its first lockdown failed, with the error the Server gave. It shows before a Server's first report too, and
replaces the high finding of a lockdown that failed while the firewall works, such as a change to SSH.

Five kinds of finding open an [Alert](alerts.md): security updates waiting for a week, a port the outside
scan reached, a port Fastploy opens that the outside scan found blocked in front of the Server (resolved once
a scan reaches it again), an operating system that loses security fixes within 90 days, and any other
critical finding.

The top of the Security tab sums up every Server: how many there are, the findings by severity, when the
newest report arrived, and the ports the latest outside scans reached, on one line when every Server agrees
and per group of Servers otherwise. It also names the Servers it cannot vouch for: waiting for a Fastploy OS
update, waiting for a first report, with a report a day or more old, behind NAT or without a public address, or not
scanned yet. The Lockdown section counts what SSH does on the Servers (off, keys only, accepting passwords,
or keeping them because no account has a key), and a firewall rule that opens TCP 22 says when SSH is off on
the Servers it applies to. Both read only current reports and say nothing while one is missing or out of date.

Security support ends are recorded in `OS_SECURITY_SUPPORT_ENDS`: the end of Ubuntu's standard support, and
the end of Debian LTS. Update the table when a vendor changes its schedule or Fastploy supports a new
release.

## Lockdown

Each Compute has one lockdown, chosen on the Security tab. A Compute that never chose one uses **Standard**,
so a new Server is locked down as soon as its Agent first checks in.

| Lockdown | What the Agent does |
| --- | --- |
| Standard | Loads the firewall below. Writes `/etc/ssh/sshd_config.d/00-fastploy-lockdown.conf`: keys only (`PasswordAuthentication no`), `PermitRootLogin prohibit-password`, no empty passwords, no keyboard-interactive or X11 forwarding, four tries per connection. Writes the hardened kernel settings to `/etc/sysctl.d/60-fastploy-hardening.conf` and applies them. Turns on network time. |
| Strict | Standard, then stops, disables and masks `ssh.socket` and `ssh.service`. It records which of them were enabled in `/var/lib/fastploy/security/ssh-disabled`, and switching back to Standard or Off enables exactly those again. |
| Off | Removes everything above. Running kernel values stay until the next restart. |

The SSH drop-in's name sorts before cloud-init's `50-cloud-init.conf`, and OpenSSH keeps the first value it
reads, so a cloud image cannot turn password sign-in back on. The Agent checks the result with `sshd -t` and
removes the drop-in if OpenSSH refuses it. While no account has an SSH key, the lockdown keeps password
sign-in on and says so, because turning it off would lock everyone out of SSH.

The lockdown and the firewall are desired state. For each Server, the control plane computes what it should
apply and a revision that changes with any part of it: the lockdown, the rules, the Compute's App Port
Exposures and public database ports, and **Re-apply**, which only moves the revision. The Agent receives each revision as a `security.desired` work item
over its session ([Agent protocol](agent-protocol.md#work-and-results)), applies it in a transient systemd unit
(its own binary with `--apply-security`), and reports the revision and any error as the item's result. A change
reaches every connected Server within seconds. A failed revision never counts as applied: the error shows on the
Security tab, and the control plane sends the revision again until it succeeds, within about 5 minutes of the failure at
first and an hour apart in the end ([Agent protocol](agent-protocol.md#work-and-results)), and at once when the Agent
reconnects. **Re-apply** sends it at once too.

## Firewall

The lockdown's chains live in the Agent's one nftables table, `inet fastploy`, beside its port protection, and are
loaded only while a lockdown runs ([Compute firewall](compute-firewall.md)). They filter only traffic addressed to the
Server itself (`fib daddr type local`).

They always accept loopback, the private network (`wg0`), Tailscale (`tailscale0`), the Server's containers to its
address in the container network, replies to connections the Server opened, ICMP, and DHCP replies. A container that
connects to the Server's public address meets the same rules as the internet: it reaches public Apps and public
databases there, and no closed port, SSH included unless a rule opens it. A port limited to some sources admits the
Compute's own Apps too when the control plane opens it. They open
web traffic (80, 443), the private network's WireGuard port (UDP 51820), every App public port, the ports public
databases listen on, and the Organization's rules. Everything else addressed to the Server is dropped. The Security
tab shows Fastploy's own openings as locked rows. A change writes the whole table to `/etc/fastploy/firewall.nft`,
checks it with `nft -c -f` and loads it with one `nft -f`; `fastploy-agent boot firewall` loads it again at boot. The
security report's `firewall.filtering` says whether the lockdown's chain is loaded; the drop counters are read from
that table.

The Agent checks every 10 seconds that its rules are live and puts them back ([Compute
firewall](compute-firewall.md#keeping-the-rules-live)). When it cannot, its security report says so, and the control
plane forgets the revision the Server applied and sends it again. A Server whose firewall does not work:

- takes no App while it is being set up: it becomes active only once its firewall is known to work ([Agent
  protocol](agent-protocol.md#messages));
- stays active and keeps serving when it was active before, since stopping its Apps protects nothing;
- starts no App after a restart of the Server until the rules are live, and starts them all by itself then ([Compute
  firewall](compute-firewall.md#units));
- with a damaged rules file, runs a lockdown of its own that opens only SSH until Fastploy sends the rules again, at
  once when it is connected ([Compute firewall](compute-firewall.md#a-damaged-state));
- shows "Firewall not working" in the Compute's Servers, a critical finding on the Security tab, and an Alert. While its
  Apps wait for the firewall, the Servers list and the Server unhealthy Alert say that they are down because of it.

A rule opens a TCP or UDP port or range, to anyone or to one IPv4 or IPv6 address or range, on every Server
or on one. No rule exists until someone adds one, so SSH (22) is closed to the internet on a new Compute;
reach Servers over Tailscale, the private network or the Server terminal, or add a rule for SSH. Rules
cannot open the private network's port, and a Compute holds at most 200 rules.

A rule stays open for 1 hour, 24 hours, 7 days or always (`expiresAt`). A temporary rule leaves the desired
state the moment its time passes, which changes the revision then and only then, so each Server closes it
as soon as it receives that revision. The Security monitor's minute job (`server-security-monitor.service.ts`) deletes closed
rules and wakes their Servers. **My address** fills "Allowed from" with the address the browser connects to
Fastploy from, read like Better Auth reads it: `cf-connecting-ip`, which Cloudflare sets in front of the
control plane; outside production also `x-real-ip` from a local proxy; never `x-forwarded-for`. An IPv4 address on an IPv6
socket (`::ffff:203.0.113.7`) becomes plain IPv4. An IPv6 address comes with a note: the browser may reach
Fastploy over IPv6 while the Server sees the visitor's IPv4 address.

While a firewall rule opens a TCP port to anyone, the outside scan finding that port open is expected, like
an App public port.

## Traffic blocking

The Security tab blocks visitors for the whole Compute, on every Server, while a lockdown is on: Lockdown Off
removes the firewall table and every block with it.

| Setting | Direct visitors (Server firewall) | Visitors through Cloudflare's proxy (fastploy-proxy) |
| --- | --- | --- |
| Blocked addresses | Dropped on every port but TCP 80 | Addresses and ranges refused with 403 on HTTPS by `Cf-Connecting-Ip` |
| Blocked countries | Dropped on every port but TCP 80 | Refused with 403 on HTTPS by `Cf-Ipcountry`, in any case |
| Only Cloudflare | 80 and 443 accept only Cloudflare's edge | Unchanged |

**The firewall.** The desired state carries a `blocking` part: the blocked addresses, the blocked countries
with a hash of their ranges, and the addresses that are never blocked. The Agent renders them into
`inet fastploy_access` as interval sets (`blocked4`, `blocked6`) and interval maps from each country's ranges to
its named counter (`countries4`, `countries6`), merging overlapping and adjacent entries first, since nft refuses
overlapping intervals. The inbound chain jumps to `chain blocks` after ICMP and DHCP replies and before any port
it opens, so a blocked country cannot reach public database ports or App public ports either. `flush table`
keeps set elements, so the file flushes each set on its own and refills it; removing every block empties them.
Connections that were open before a block keep running until they close.

TCP 80 stays open to blocked visitors because the proxy's plain HTTP listener only redirects to HTTPS or answers
ACME HTTP-01 challenges, so certificates keep renewing while, say, the United States is blocked.

Never blocked: the Compute's own Servers (public and private addresses), private, loopback and link-local
ranges, Cloudflare's edge (the proxy checks those visitors), and the control plane's own public IPv4 address,
which the outside scan comes from. The control plane learns that address from Cloudflare's trace
(`https://1.1.1.1/cdn-cgi/trace`, every six hours, in the background). With Only Cloudflare on, 80 and 443 are not
counted as opened to anyone, so the scan finding them closed is not a "blocked before it reaches the Server"
finding.

**Countries.** Country ranges come from [DB-IP Lite Country](https://db-ip.com/db/download/ip-to-country-lite)
(CC BY 4.0, "IP data by DB-IP", credited on the Security tab). The control plane downloads the monthly file
(`dbip-country-lite-YYYY-MM.csv.gz`, last month's while this month's is not out), checks that every line parses
and that it holds at least 300,000 ranges in 200 countries, and stores it in `IpCountryDataset`; a failed or
unreadable download keeps the stored file. The ten-minute `traffic-blocking` job checks for a new month. Servers
never download it (ADR 0005): the desired state carries only `countryRangesHash`, and the Agent fetches the
ranges once per hash as a signed artifact (`GET /v1/artifacts/country-ranges.<hash>`, gzip-compressed JSON). Until that succeeds the
Server keeps the ranges it last applied and tries again. A Compute blocks at most 150,000 country ranges (the
United States alone has about 92,000): nft needs about 1.5 KB per range while it loads them, so a change stays
near 250 MB of memory for a few seconds.

**The proxy.** Behind Cloudflare a visitor connects from Cloudflare's addresses, which the firewall lets through.
Each Server's `proxy.config` carries the Compute's blocked countries and addresses (`blocking`) with Cloudflare's
ranges (`cloudflareRanges`), and fastploy-proxy checks every HTTPS request before routing it
(`proxy/internal/middleware/block.go`): a request whose connection comes from Cloudflare's ranges, with a
`Cf-Ipcountry` that is a blocked country (in any case) or a `Cf-Connecting-Ip` inside a blocked address or range,
gets 403 and counts in `fastploy_proxy_http_blocked_requests_total`. The proxy reads those headers only from
Cloudflare's own connections, so a direct visitor cannot spoof them; direct visitors stay with the firewall. Ranges
apply to Cloudflare's visitors too (ADR 0034, decision 28). A change to blocking
wakes the Compute's Servers, which fetch the new document within seconds; the ten-minute `traffic-blocking` job
wakes them again, so Cloudflare's current ranges arrive and expired addresses leave.

**Only Cloudflare.** Web traffic (80, 443) opens only to Cloudflare's ranges, the Compute's Servers and the
control plane. Generated domains, tools and Environment Previews on them, and domains Cloudflare does not proxy
stop answering, and so do HTTP-01 certificate checks for those domains; the Security tab lists them and asks for
confirmation. Public databases and App public ports are not affected.

**Counts.** Each Server's security report reads the firewall's drop counters with
`nft -j reset counters table inet fastploy_access` (`inet fastploy` on the Agent's Servers), so each report carries the packets dropped since the last
one (`firewall.blockedDrops`, by country code, or `addresses`). The control plane adds them to
`ComputeBlockedTrafficDay` by UTC day and keeps 90 days. The map counts firewall drops only; the requests the
proxy refuses count in its own metrics, not on the map. A report that cannot be delivered loses its counts.

A blocked address can expire after 1 hour, 1 day, 7 days or 30 days. It leaves the firewall's desired state at
once and the proxy's document with the next ten-minute pass. The tab warns when the person choosing blocks their own address
(`cf-connecting-ip`) or country (`cf-ipcountry`); the dashboard itself stays reachable.

## Hosting provider firewalls

Many hosting providers filter traffic before it reaches a Server: a cloud firewall, a security group, or a
network ACL. Fastploy cannot change those, so allow these ports there:

| Port | Protocol | From | For |
| --- | --- | --- | --- |
| 80, 443 | TCP | Anywhere | Web traffic and HTTPS certificates |
| 51820 | UDP | The Compute's other Servers | The private network (`wg0`) |
| Each public database's port | TCP | Anywhere, or the clients' addresses | Public access to databases |
| Each App public port | TCP or UDP | Anywhere, or the clients' addresses | App public ports |
| Each firewall rule's ports | As in the rule | As in the rule | Your own rules |

Allow everything else the Security tab lists too. When a TCP port Fastploy opens to anyone stays silent from
outside, the Servers tab shows "Port 443 is blocked before it reaches the Server" and an Alert opens, as
[the outside scan](#the-outside-scan) explains. ufw on the Server drops traffic the same way, and the finding
says so when ufw runs.

## System updates

System updates are the operating system's packages and restarts; Fastploy OS updates are separate
([Compute maintenance](compute-maintenance.md)). Each Compute has three settings, all on by default:

- **Automatic security updates.** Part of the desired state: the Agent installs `unattended-upgrades` if it
  is missing and writes `/etc/apt/apt.conf.d/52fastploy-updates`, which sorts after the distributions' own
  files and turns the daily package list refresh and unattended upgrades on or off. It always keeps
  `Unattended-Upgrade::Automatic-Reboot` off: Fastploy restarts Servers itself.
- **Automatic restarts.** In a weekly window (a day, an hour and an IANA time zone; Sundays at 03:00 UTC by
  default), each Server that needs a restart gets one. A Server needs one when a kernel Fastploy would boot
  is installed but not running, or `/var/run/reboot-required` names a package other than a kernel no Server
  boots (see [Kernels](#kernels)).
- **Monthly updates.** In the first window of each month (its first seven days), every Server installs all
  updates, not only security fixes, before the restarts.

A window stays open for two hours. The runner (`system-update-runner.service.ts`, every 30 seconds) starts
at most one run per window, and a Compute runs at most one system update at a time, window or manual,
guarded by a Postgres advisory lock. **Update now** starts a run by hand: install security updates,
install all updates, restart if needed, or restart, on every Server or on one.

A run is a list of steps, one Server at a time, App Servers first and Control Servers last. A step:

1. **Waits** until its Server is online and no Server of the Compute is in the middle of its step of a
   [Fastploy OS update](compute-maintenance.md). A restart on a Compute with another Apps Server also waits
   until every other Server is connected, then drains the Server (`drain.service.ts`): each stateless Replica
   starts on another Server and stops here once every entrance routes to its replacement, and its Cron jobs
   move. Apps keeping data on the Server stay, are taken out of every endpoint and restart with it. A
   one-Server Compute, or one whose other Servers run no Apps, restarts in place.
2. **Runs** on the Server: the Agent receives it as a `security.operation` work item (a restart as `reboot`)
   and runs a fixed script as a transient systemd unit (`fastploy-system-update-*`), with
   `DEBIAN_FRONTEND=noninteractive`, `NEEDRESTART_SUSPEND=1` and apt's lock timeout, and reports the result and
   the last 8 KB of output as the item's result. For a restart, the Agent reports `RESTARTING` first and waits up
   to a minute for Fastploy to record it, restarts the Server, and once it starts again reports whether the
   Server came back on the kernel it was to boot ([Agent protocol](agent-protocol.md), "Restarts"). A restart
   that failed, or came back on another kernel, fails the step with the Agent's reason.
3. **Checks the restarted Server** once it reports a new boot ID, its Agent reported the restart, and it is
   connected, before it takes Apps again: a heartbeat after the check began must say Fastploy's containerd answers (within 2 minutes), then
   the Agent runs the runtime check (`runtime.check`, [Agent protocol](agent-protocol.md#updates-and-the-server-bundle)):
   a container drops to an unprivileged user as `gosu` does in every database image when it starts. Servers
   whose Agent predates the check are checked by the heartbeat alone (see [Kernels](#kernels)).
4. **Keeps the kernel** that passed: the Agent makes it the kernel every boot uses.
5. **Takes Apps again**, then waits until the Server started the Apps that stayed on it ("Starting Apps").

A step fails when it cannot start within 30 minutes, run within 90, come back within 45, or pass its check
within 10, and its error names what it waited for, such as the volume or the Server that was not Ready. A
failed step fails the run, skips the steps after it, gives its Server back to Apps, and opens a **System update
failed** Alert. A Server whose check failed, with no kernel to go back to, stays closed to Apps instead, since
databases could not start on it; a restart that passes the check opens it again. A Fastploy OS update does
not start a Server's step while a system update runs on the Compute. On a one-Server Compute, owners and
admins get an email the day before a window that will restart the Server.

### Kernels

Fastploy chooses the kernel each Server boots, so an Ubuntu kernel that breaks containers reaches one Server
at most and never stays. Ubuntu's 7.0.0-42 kernel was such a case: an AppArmor change dropped the signals Go
sends between its own threads inside containers, so gosu hung and no database could start, while the Server
itself looked healthy.

- **The boot default is a kernel that worked.** The Agent writes `/etc/default/grub.d/99-fastploy-kernel.cfg`
  with `GRUB_DEFAULT` set to its running kernel when it first starts, and later to each kernel that passed the
  check. A restart Fastploy did not plan, such as the hosting provider's maintenance, boots that kernel, never
  one that was installed but never checked.
- **A restart tries a new kernel for one boot.** The restart operation names the kernel to boot (the newest
  installed that never failed) and the fallback. The Agent pins the fallback as the default and boots the new
  kernel once with `grub-reboot`, reading the menu entry IDs from `/boot/grub/grub.cfg`, so a kernel that does
  not come up hands the next boot back to the fallback.
- **A failed check goes back.** The Server stays closed to Apps and restarts into the kernel it ran before. If
  it passes there, the new kernel was the cause: Fastploy records it as failed, the step fails saying so, and
  the Compute's Security tab treats it as failed, so none of its Servers boots it again. If it fails there too,
  the kernel is not blamed. A check that did not finish in time blames no kernel and gives the Server back to
  Apps.
- **A kernel that did not boot is the Server's own.** A restart that came back on the fallback kernel records the
  named one as unbootable on that Server: its restarts skip it until a newer kernel is installed or someone starts
  a Restart by hand ([Maintenance](compute-maintenance.md#the-runtime-check)).
- **A failed kernel counts for its Compute.** The `ComputeFailedKernel` table holds each release that failed on one
  of a Compute's Servers, with why. A Server's report is one organization's word, so it never keeps another's
  Servers off a kernel. The `FailedKernel` table holds the ones no Server boots, which only a migration adds:
  Ubuntu's 7.0.0-41 to -43 generic and 7.0.0-1015-oracle kernels. The worker's log names each kernel that fails on a
  Compute, so an operator sees one that fails on many. A Server running a failed one shows a high
  finding naming the kernel a restart moves it to, and a kernel no Server boots asks for no restart.
- **Older Agents** (before 0.7.0) restart into whatever GRUB picks; their Servers are still checked, and one
  that fails stays closed to Apps.

## Server terminal

Owners and admins open a root shell on a Server from the Security tab, without SSH. Each Compute has an
**Allow the Server terminal** switch, on by default. Opening a terminal takes three things:

- **A reason**, 8 to 500 characters, kept with the session and in the audit log.
- **A fresh two-factor code.** The user must have two-factor authentication on; Fastploy checks the code
  with Better Auth's `verifyTOTP`. Five wrong codes in 15 minutes lock the user out of the terminal for the
  rest of that window, counted from `server.terminal.verify` denials in the platform audit log.
- **An active, connected Server** of the Compute.

Opening creates a `ServerTerminalSession` in `PENDING` and sends the Server a `terminal.open` work item with the
session ID. The Agent then accepts the session over its own connection to the gateway
([Agent protocol](agent-protocol.md#work-and-results)). The control plane accepts one connection per session, from that session's Server, within two
minutes; the session becomes `ACTIVE`. Sessions the Server never connects to end as "The Server did not
connect." The Agent runs `bash -l` in `/root` as a transient systemd unit (`systemd-run --pty`, unit
`fastploy-terminal-<id>`, at most four hours), since its own unit's sandbox hides home directories and
private temporary files.

The browser attaches to its own session through the `/server-terminal` Socket.IO namespace. The control
plane relays keystrokes and window sizes to the Agent and output back, and ends the session when:

- either side closes, or the other side does not connect within a minute;
- nobody types for 15 minutes;
- it has run for four hours;
- the user signs out or stops being an owner or admin of the Organization, checked every 30 seconds.

Only output is recorded, never keystrokes, so a password typed at a hidden prompt stays out of the
recording. The recording is asciicast v2, gzipped into the session row, and stops at 5 MB of output. The
Security tab lists the latest 20 sessions with who opened each, why, how long it ran and how it ended;
**Recording** replays the output and downloads it as a `.cast` file that `asciinema play` can replay with
its timing. Opening and closing a session are audited as `server.terminal.open` and `server.terminal.close`.

## Sign-ins

The Security tab shows each Server's latest sign-in ("root from 203.0.113.4 by SSH key, 2 days ago") and the
rest of the last 30 days behind it. The Server terminal never appears: its shell runs under `systemd-run`, which
neither sshd nor `login` records. Tailscale SSH runs `login -f`, so its sessions are in wtmp too, under their
tailnet address.

The records are only as complete as the Server keeps them. Without a persistent journal (`/var/log/journal`
missing), sshd's and tailscaled's lines go back only to the last restart, and older sign-ins come from wtmp
alone, without their method; the tab says so. Servers without `/var/log/wtmp`, such as those that moved to
wtmpdb, list only what the journal holds, so console sign-ins are missing there.

Each report's sign-ins since the previous report (allowing ten minutes for one written as it reported) go into
the [Security activity](#security-activity) history once, keyed by Server, second, account and address, so a
sign-in found again in the next report, or found later in wtmp only, is not recorded twice. A Server's first
report with sign-ins only sets the starting point: its backlog is listed on the tab but neither recorded nor
alerted. The **Someone signed in to a Server** [Alert](alerts.md) lists a Server's sign-ins of the last day
and closes quietly a day after the latest.

So that Alert opens within minutes rather than with the next six-hourly report, the Agent checks for a
new sign-in once a minute (`ReadSignInMarker`): it stats `/var/log/wtmp`, which grows with every session, and
asks the journal for sign-in lines since its previous check, with a minute of overlap. Only when either moved
does it send a report at once. The first check after the Agent starts only sets the starting point, since the
report it sends at start already covers what came before.

## SSH keys

The Security tab lists every key once, with each Server, account and file that accepts it and what limits it
(`from=`, `command=`), so a key shared across Servers stands out. **Remove** asks an owner or admin for the
account's name, typed again, and a fresh two-factor code, the same bar and the same lockout counter as the
Server terminal. Fastploy refuses to remove an account's last key while OpenSSH runs, the account has no
password sign-in over SSH, and the Server terminal is off: nothing Fastploy can see would still let anyone in.
Tailscale SSH does not count, because the tailnet's policy is not visible to Fastploy.

A removal is an `SshKeyRemoval` row the Agent receives as a `security.keyRemoval` work item. It runs its own
binary with `--remove-ssh-key` as a transient systemd unit (`fastploy-ssh-key-removal-*`) and reports the
removal as the item's result. The Agent recomputes the
account's files itself, follows symlinks to the file they point at, and removes only lines whose key has that
fingerprint, keeping every other byte: comments, options, lines OpenSSH cannot read, and CRLF endings. It
writes a temporary file beside the original with the same owner and mode, reads the original again, and
renames over it only if nothing changed meanwhile; otherwise it starts over, and after three tries it fails
without changing the file. A Server that does not pick a removal up within 15 minutes, because it is offline,
gets it expired with that reason; a late result still counts. Cloud images can add keys back at boot
(cloud-init's `ssh_authorized_keys`, a provider's agent); remove them at the source too.

## Security activity

Each Compute keeps a history of what changed its security and who did it: lockdown changes and Re-apply,
firewall rules added (with how long they stay open) and removed, temporary rules Fastploy closed, system
update settings and runs, the Server terminal switch and sessions, SSH key removals
and their results, and sign-ins. The Security tab lists it newest first, and
`GET /api/v1/computes/:computeId/security/activity?before=&limit=` (`before` is the ID of the previous page's last entry; entries are ordered by time, then ID, so none is skipped at a page boundary) returns it to owners and admins with a key
not limited to Projects. Entries older than a year are deleted by daily maintenance. Code adds an entry with
`securityActivityService.record` (`src/server/compute/security-activity.service.ts`); keys of `details` that
name secrets are dropped, but callers pass none. The CLI has no command for it: the CLI works on a
repository's linked Environments with keys that are often limited to some Projects, while the history belongs
to a Compute and needs an unlimited key.
