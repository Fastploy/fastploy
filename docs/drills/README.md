# Super test

The end-to-end proof that Fastploy works on real infrastructure, before customers depend on it. Unit and integration tests prove the code; these flows prove the product: real Servers, real DNS and TLS, real databases, real failures.

Each flow names what it proves. Flows 01 to 08 walk the product as a customer and an operator use it; the later flows each prove one part of the runtime on real Servers.

## How to run it

1. Get everything in [00-prerequisites.md](00-prerequisites.md). Nothing in this directory holds a secret, a key or a password, and nothing ever should.
2. Copy [results/TEMPLATE.md](results/TEMPLATE.md) to `results/YYYY-MM-DD.md` and fill it in as you go.
3. Run the flows in order. Each one lists its setup, its steps, what passes, the evidence to record, and its cleanup. A flow that fails stops there: record what you saw, fix it in code, release, and run that flow again on the new release.
4. Clean up as each flow says, then delete the throwaway Servers and the drill Organization's resources.

| Flow | Needs | Time |
| --- | --- | --- |
| [01 New customer journey](01-new-customer-journey.md) | Drill Compute | 1 h |
| [02 Database backup and restore](02-database-backup-restore.md) | Drill Compute, a bucket | 2 h |
| [04 Networking, DNS and TLS](04-networking-dns-tls.md) | Drill Compute, spare Cloudflare domain | 1.5 h |
| [05 Builds, registry and deploys](05-builds-registry-deploys.md) | Drill Compute, lab repository | 1.5 h |
| [06 Cron jobs, logs and Team](06-cron-jobs-logs-team.md) | Drill Compute, a second account | 1 h |
| [07 Control-plane disaster recovery](07-control-plane-disaster-recovery.md) | Scratch VM on Proxmox, owner approval | 1.5 h |
| [08 Capacity and cleanup](08-capacity-and-cleanup.md) | Drill Compute | 1 h |
| [09 Databases on the runtime](09-databases-on-the-runtime.md) | Drill Compute | 1.5 h |
| [10 Cron jobs on the Agent](10-cron-jobs-on-the-agent.md) | The lease drill's Servers, a third drill guest | 4 h |
| [11 Database Backups on tasks](11-database-backups-on-tasks.md) | Drill Compute, an R2 and an S3 bucket | 2 h |
| [12 Volume Backups on tasks](12-volume-backups-on-tasks.md) | Drill Compute, two Apps Servers, an R2 bucket | 2.5 h |
| [13 PostgreSQL major upgrade](13-postgres-upgrade.md) | Drill Compute, an R2 bucket | 1.5 h |
| [14 Volume moves](14-volume-moves.md) | Drill Compute, three Apps Servers (one reached over the hub), a Build Server | 3 h |
| [15 Drains](15-drains.md) | Drill Compute, three Apps Servers, a laptop with `hey` | 3 h |
| [16 PostgreSQL point-in-time recovery](16-postgres-point-in-time-recovery.md) | Drill Compute, two Apps Servers, the R2 drill bucket | 3 h |
| [17 Runtime upgrades](17-runtime-upgrades.md) | A drill canary Compute, a drill Compute with two Apps Servers, three releases, a laptop with `hey` and `websocat` | 3 h |
| [18 Databases and volume Apps after a Server loss](18-server-loss-data.md) | Drill Compute, three Apps Servers on Proxmox guests, the R2 drill bucket | 4 h |
| [19 Autoscaling](19-autoscaling.md) | Drill Compute, two Apps Servers, a laptop with `hey` | 1.5 h |
| [20 Protection and Traffic blocking](20-protection-and-traffic-blocking.md) | Drill Compute, a Cloudflare-proxied domain, a VPN | 1 h |
| [21 Public databases](21-public-databases.md) | The test bed's two Servers, a drill Compute on them | 1.5 h |
| [22 The registry](22-registry.md) | The test bed's two Servers, a throwaway bucket, a drill Compute | 2 h |
| [23 Builds on the runtime](23-builds-on-the-runtime.md) | The test bed's two Servers, a drill Compute with a Build Server | 2 h |
| [24 Volume Test restores](24-volume-test-restores.md) | Drill Compute, two Apps Servers, the R2 drill bucket, an Alert channel | 1.5 h |

## Ground rules

- **Never on customer or owner workloads.** Not the operator's own Projects, not a Compute that runs real workloads for anything destructive, not a customer Organization. Destructive steps run only on the drill Compute.
- **Production control plane, drill Organization.** The flows use the production control plane, because that is what customers use, with a drill Organization or Project that holds nothing else.
- **Secrets stay where they live.** Values come from Zeeli Vault or Fastploy; check one exists by its length (`echo ${#NAME}`), never print it. The drill SSH key stays in `~/.ssh` on the operator's machine.
- **Record the release.** Every result names the Fastploy release, the Agent version and the date, so a pass proves that release and no other.
- **Clean up.** Every flow ends with what to delete. A drill left running costs money and confuses the next one.

## Multi-Server drills (DR-n)

The invariants in [runtime-ux-invariants.md](../runtime-ux-invariants.md) name these. Tiers: T1 Go with real
containerd in a privileged guest, T3 multi-Server drills, T4 the bare Servers.

T1 runs in pull request CI (`go-integration`, on a GitHub-hosted VM that `tools/drills/test-bed.sh ci` makes a test
bed). The distro matrix (`distros.yml`, `tools/drills/dr-distros.sh`) runs T1 again every night in a virtual machine of
each supported Ubuntu release, on its own kernel, with the preflight and the firewall across a reboot. The T3 and T4
drills run by hand on the test bed, which `tools/drills/test-bed.sh setup` prepares: no workflow runs them and no CI
runner lives on the test bed.

| # | Drill | Tier | Passes when |
| --- | --- | --- | --- |
| DR-1 | install, repair, uninstall on a named device and loop files, with each role, and on a Server running Docker | T3, T4 | refusals shown; repair changes nothing; after a day of pulls, images are pruned before the threshold |
| DR-2 | reboot with the control plane down | T4 | firewall, `wg0`, volumes, containerd, the Agent and the proxy come up; Apps serve |
| DR-3 | a dropped session | T3 | work and the report journal resume; nothing runs twice |
| DR-4 | NAT-to-public and NAT-to-NAT through the hub, with containers | T3 | every pair reaches the other's containers on the expected path at a 1,340 underlay |
| DR-5 | Agent update and rollback | T3, T4 | a bad update rolls back at 90 s; no container restarts |
| DR-6 | firewall reboot | T4 | ports filtered before containerd starts |
| DR-9 | a Server holding a Continuous PostgreSQL database (fresh archive and lagging archive), a MySQL database and a volume App is lost, then returns | T3 | only the fresh PostgreSQL relocates, no earlier than T0 + 10 minutes, on a new timeline and WAL prefix, with its recovery point shown; the others get the Alert and the action only after the three-signal verdict, with the exact window; they serve their own data when the Server returns first or after a restore that failed before its swap; a returned copy is never mounted or started |
| DR-11 | runtime upgrade through the bundle, the proxy's included, under load | T3 | one Server at a time, drained; rollback on failure; a proxy upgrade under 200 requests per second with open WebSockets gives zero resets and zero 5xx |
| DR-13 | snapshot and clone of a database under write load | T3 | `pg_amcheck` and `pg_checksums` clean; freeze within budget |
| DR-14 | PostgreSQL failover on three Servers | T3 | every acknowledged commit present; the address follows |
| DR-15 | large transfers and a volume move | T3, T4 | equal manifests |
| DR-16 | Rebuild from backups | T3, T4 | every row kept; data ages shown |
| DR-17 | isolation: preview to production, builds to private ranges, Docker's bridge to Fastploy's containers | T3 | refused both ways on one Server and across; allowed traffic flows |
| DR-18 | fsync preflight on the bare Servers | T4 | values recorded; the preflight's verdict matches them |
| DR-19 | certificates on entrances; public databases | T4 | the wildcard issues through the delegation; TLS connections succeed |
| DR-20 | the restore, rehearsed from the backup set | T3, T4 | every manifest and digest equal; every App answers through `curl --resolve` |
| DR-21 | filling the volume filesystem | T3 | restore points reclaimed oldest first; the Alert opens; no write error before 2% free |
| DR-22 | killing the Agent mid-freeze | T3, T4 | thawed within 15 s; a reboot thaws at boot |
| DR-23 | the outside probe against a lying Server | T3 | probed only at its own address |
| DR-24 | twenty Servers from one list | T3 | every row joined or failed alone |
| DR-25 | the control plane down for an hour, on a one-Server and a three-Server Compute | T3 | containers run and restart locally; cron jobs fire; the proxy and resolver serve; events and Runs arrive once afterwards |
| DR-26 | Agent restart and update | T1, T3 | no container restarts |
| DR-27 | rolling deploys under load | T3 | 200 requests per second through ten deploys: zero failures; WebSockets closed only after the drain window |
| DR-28 | the failure verdicts on real containerd | T1 | crash, OOM, missing image, probe 404 and wrong port give the recorded sentences |
| DR-29 | a Server killed, a gateway restart, a partition | T3 | replacements available within 60 s; no rescheduling on the gateway restart or the partition |
| DR-30 | a drain for removal and a Restart window under load, with Cron jobs on the drained Server | T3 | zero failed requests; the jobs move and never run twice |
| DR-32 | PostgreSQL point-in-time restore ([16](16-postgres-point-in-time-recovery.md)) | T3 | the restore's manifest equals the recorded LSN's |
| DR-33 | the control plane restored an hour back, with a PostgreSQL relocation, a Cron job move and two Volume moves inside the lost hour, one of them under way at the restored moment | T3 | no Agent deletes anything newer; the relocated database and the moved job stay where they went, at their epochs; the moved Volumes stay with their newest data and their Apps start on it; the old copies stay fenced and never start |
| DR-34 | the lease matrix: a one-Server Compute with the control plane down for an hour; the control plane down with the mesh up; a two-Server Compute whose peer is in maintenance, then cut off; one Server cut off from everything, with a 30-minute Run in progress; two Servers of a five-Server Compute partitioned together from the rest (a site whose uplink drops); a takeover-set member whose wall clock is ten minutes behind; a Server added and one removed during a partition; a guest suspended for 5 minutes (`CLOCK_BOOTTIME` advances); a guest stopped by the hypervisor for 15 minutes | T3 | nothing stops in the first two cases; an isolated Server fences at its lease, ends the Run within G and fences even when its only peer is down; the co-partitioned pair and the skewed member's case are never moved automatically, and an Alert opens; the control plane acts no earlier than T0 + 180 s and T0 + 10 minutes on both clocks, only towards Servers the lost Server acknowledged; the suspended guest resumes fenced; in every case but the hypervisor stop, no job runs on two Servers and no database has two primaries; for the hypervisor-stopped guest, no new Run starts, and its running Run and PostgreSQL stop within P + G (40 s) after its first answer and never more than L + P + G (130 s) in all, with those writes kept apart in `returned/` |
