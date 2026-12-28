# Alerts

An Alert says that something in production needs attention: an App that keeps crashing, a Server that
went quiet, a Backup that failed. Fastploy opens an Alert when it sees the problem, tells the
Organization's owners and admins, and resolves the Alert when the problem is gone. Open Alerts and those
resolved in the last seven days are listed under **Alerts** in the sidebar. An App's Alerts show to
whoever may read the App, a Backup's to whoever has access to Backups, and the rest to owners and admins.

Each owner and admin marks open Alerts read for themselves, one at a time or all at once. A read Alert leaves
their Overview's **Needs attention** and the count beside **Alerts** in the sidebar; it stays on the Alerts page
until it resolves, and the Overview still says how many read Alerts are open. Mark it unread to bring it back.
Reading an Alert changes nothing for the rest of the team, and the count checks for new Alerts every minute.

## What Fastploy watches

Every check reuses a signal Fastploy already has, and none asks a Compute: Servers, Replicas and Apps are judged
every minute from the rows the Servers' reports write, and Volumes every 15 minutes from their storage reports.

| Alert | Subject | Opens when | Resolves when | Seen by |
| --- | --- | --- | --- | --- |
| Replicas keep crashing | App | A Replica at least two minutes old crashed in the last 10 minutes, or waits to restart after a crash, and it was the second crash in a row or more: a run of 10 minutes starts the count again, and a Server's restart is no crash | No Replica of the App shows it | The Servers' reports, every minute |
| Replicas ran out of memory | App | A Replica at least two minutes old was stopped for running out of memory in the last 10 minutes | As above | As above |
| Image cannot be downloaded | App | A Replica at least two minutes old cannot pull its image | As above | As above |
| App not running | App | An App that should run (not stopped, being deleted, or a preview), with no rollout under way, has had fewer ready Replicas than it runs for 5 minutes; the detail says how many are ready and why the others do not run | It has all its Replicas ready again, or the App is stopped or deleted | As above |
| App can't leave a lost Server | App | Fastploy declared a Server lost and the App cannot move off it by itself: it keeps its data there, or its Cron job or database could not move because another Server could not confirm the loss; the detail says which | The Server is back | Server failure detector, in the worker |
| Deployment failed | App | A Deployment ends in `ERROR`: it cannot succeed, its Build failed, or its rollout failed; the detail is the reason | A later Deployment of the App runs on every Replica | Deployment runner, rollout monitor |
| Server offline | Server | Its Agent has had no session and no heartbeat for 5 minutes; the detail says when Fastploy last heard from it, and whether the Compute's Apps keep serving from Replicas on other Servers | It connects again, or the Server is removed | Sessions and heartbeats, every minute |
| Server unhealthy | Server | A connected Server whose heartbeat says the service that runs Apps on it stopped answering, or that it is low on memory or process IDs, or that it has been low on disk for 10 minutes, the time its Agent needs to remove unused images; when that service waits for a firewall that isn't working, the detail says the Server's Apps are down because of it | It reports healthy again, or the Server is removed; when it goes offline instead, it closes without a "Resolved" message | As above |
| Backup failed | Backup schedule | The schedule's latest finished Backup failed, or its latest finished restore test failed, or restored fewer tables or under half the data of the Backup before; when that was on purpose, the next Backup, compared with the smaller one, closes it | A later Backup completes and, after a failed restore test, a later test passes; or the schedule is paused or deleted | Database, every minute |
| Backups overdue | Backup schedule | No Backup finished since a scheduled slot, one schedule interval after the slot (at least an hour, at most six), and the latest did not fail and none is still running (those open Backup failed or Backup or restore stuck instead) | A Backup started after that slot completes, or the schedule is paused or deleted | Database, every minute |
| Backup or restore stuck | Backup or restore run | It is still waiting or running long after its deadline | It ends | Database, every minute |
| Old Backups not deleted | Storage Connection | A day after a Backup schedule on your own storage was deleted, that storage still refuses to delete its Backups; the detail quotes its answer | A daily try deletes them, or the Storage Connection is deleted | Database, every minute |
| HTTPS certificate not issued | Certificate | Ordering or renewing it from Let's Encrypt failed; the detail names the cause and its fix | An App domain sync that reads the certificate finds the next attempt succeeded, or no App domain uses the certificate | Route sync; database, every minute |
| HTTPS certificate expiring | Certificate | It expires within 14 days; the detail says when, and why renewing has not worked | It renews, or no App domain uses it | As above |
| Storage credentials expiring | Compute | A Server holds a storage credential with less than half its life left, so it missed its renewals; the detail says when the first expires, what stops reaching storage then (the image registry, the PostgreSQL WAL streams), and the last minting error | The Server takes a renewed credential, or the consumer goes | The worker, hourly |
| Volume almost full | Volume | More than 85% of its filesystem is used | It is at or below 85%, or the Volume is deleted | Every 15 minutes |
| Volume at risk | Server | The Server keeps Volume images Fastploy does not know, which it moved to `orphan/` and never deletes (they may hold data from before the control plane was restored); the detail names them, their total size, and where to download them | No image is left in `orphan/`, or the Server is deleted | Storage report; every 15 minutes |
| Server low on Volume space | Server | Less than 25% of its volume filesystem is free; the detail gives the free and total space and what stops as it fills: below 20% the Agent refuses snapshots, so Volume Backups and restore points fail, and below 10% Fastploy deletes the Server's restore points, oldest first | 25% or more is free again, or the Server is deleted | Storage report; every 15 minutes |
| Security updates waiting | Server | Security updates have waited on the Server for 7 days | They are installed | Security report; database, every minute |
| Port open to the internet | Server | The outside scan reached a TCP port that is not web traffic, the private network, SSH, an App public port, a public database's port or a Firewall rule, now or when it scanned | The next scan finds it closed | As above |
| Port blocked before the Server | Server | A TCP port Fastploy opens to anyone (web traffic, the private network, an App public port, a public database's port, or a Firewall rule without a source that something listens behind) got no answer from outside while the Server was up and its firewall current: something in front of it drops the port, usually the hosting provider's firewall | The next scan gets an answer, or Fastploy no longer opens the port | As above |
| Operating system losing security fixes | Server | Its release gets no security fixes any more, or loses them within 90 days | The Server is replaced by one with a supported release | As above |
| Fastploy update failed | Compute | Updating a Server's Agent, runtime or proxy failed twice; Fastploy keeps trying, at least once a day | The update completes, or a newer version replaces it | Database, every minute |
| System update failed | Compute | The Compute's latest finished system update run failed | A later run completes | Database, every minute |
| Critical security finding | Server | Any other critical finding: a firewall that isn't protecting the Server, an account with root's user ID, an account without a password, readable password hashes, or SSH accepting empty passwords | The finding is gone | As above |
| Cron job failed | Cron job | Its latest finished run, scheduled or **Run now**, failed; the detail names the run, why it failed and `fastploy logs <service> --run <name>` | A later run succeeds, or the job is suspended or deleted | Job runs, every minute |
| Someone signed in to a Server | Server | A security report shows a sign-in since the previous report, by OpenSSH, Tailscale SSH or the console. The detail lists the latest three of the last day; a Server's first report with sign-ins only sets the starting point | A day after the latest sign-in, without a "Resolved" message | A report the Server Agent sends within about a minute of the sign-in; database, every minute |
| Server work not recorded | Server | Fastploy gave up recording what a Server's Agent did for a work item: telling the work's source failed ten times ([Agent protocol](agent-protocol.md#work-and-results)). The detail counts the items of the last day and quotes the latest error | A day after the latest such item | Database, every 5 minutes |
| Server CPU high | Server | Its CPU averaged 90% or more of what it has for 10 minutes | It averages under nine tenths of the level | Usage history, every minute |
| Server memory high | Server | Its memory averaged 90% or more for 10 minutes | As above | As above |
| Server disk filling up | Server | Its disk was 85% or more full for 5 minutes | As above | As above |
| App near its CPU limit | App | An App with a CPU limit averaged 90% or more of it per Replica for 10 minutes | As above | As above |
| App near its memory limit | App | An App with a memory limit averaged 90% or more of it per Replica for 5 minutes | As above | As above |
| Requests failing | App | 5% or more of an App's requests failed with a 5xx status over 5 minutes, with at least 20 requests | As above | As above |
| Responses slow | App | The 95th percentile of an App's response times averaged 2 seconds or more for 10 minutes, with at least 20 requests | As above | As above |

Details that decide the thresholds:

- **Usage.** The usage Alerts read the minute rows of usage history ([ADR 0027](adr/0027-usage-history.md)) half
  a minute after each is recorded. Owners and admins set each kind's level and window, from 1 to 60 minutes, or
  turn it off, under Settings › Notifications › Usage Alerts; the table shows the defaults. A window counts only
  with a row for nearly every minute of it, so a Compute Fastploy cannot reach is not judged and its Alerts stay
  as they were. An open Alert resolves once usage falls under nine tenths of the level, so usage hovering at the
  level does not open and close it every minute. A kind turned off closes its Alerts without a "Resolved"
  message. An App's CPU and memory are judged against its own limits, so an App without one never opens them;
  previews never alert. Usage is every Replica's together and each Replica has the limit, so it is compared
  with the limit times the window's average ready Replicas.

- **Replicas.** The Replica rows the Servers' reports write are read every minute (`runtime-alerts.service.ts`).
  A Replica that waits to restart, pulls its image, or exited in the last 10 minutes is judged once it is two
  minutes old, so a slow start or pull may still clear, by the same classifier a rollout fails with
  (`replicaProblems` in `rollout-decide.utils.ts`) and in its words. The Agent waits at most five minutes between
  restarts of a crashing container, so a container that crashed in the last ten minutes is still crashing even while
  it runs briefly. A crash alone is not enough, though: after a Server restarts, every App on it starts at once, so
  one may miss its startup Health Check or find its database not up yet, exit once, and then run. The Agent counts
  each Replica's crashes in a row (`crashes` in its report: runs that ended in an exit or a failed start, back to the
  start once a run lasts 10 minutes), and a container it starts because the Server restarted, which left no task
  behind, is no crash and starts the count at 0. "Replicas keep crashing" opens at the second crash in a row, so a
  crash loop after a restart still opens it within a back-off or two. A crash reads by its exit code (1 an error, 137
  killed, 139 a segmentation fault, 143 stopped by SIGTERM), or as the startup Health Check that stopped it, naming
  what the check asks for. A Replica that is only not ready yet opens no Alert of its own. An App whose rollout is
  under way is its Deployment's to judge, and Apps on a Compute Fastploy cannot reach keep their Alerts as they are.
- **Causes.** The detail's first line says the cause and the fix in plain words. Later lines, under
  "Technical details", hold facts the customer can use, in Fastploy's words: what a Health Check got back
  ("The Health Check got HTTP 503.", "Nothing accepted the connection on port 3000."), an exit code, a
  registry's or Let's Encrypt's own answer. The runtime's own messages, addresses and internal names never appear on
  the first line (`replica-words.utils.ts`). An image that cannot be downloaded names a Server out of disk space,
  and an image Fastploy built that is gone from the Compute's registry asks for a new Deployment, which builds it
  again. A Replica no Server can take lists each Server's reason as placement counts them ("1 Server lacks free
  memory (the App asks for 2 GB); 1 is a Build or Web traffic Server, which runs no Apps").
- **App not running.** An App with no rollout under way and fewer ready Replicas than it runs is counted from when
  the worker first saw it short; after 5 minutes the Alert opens with the cause the rollout would name, read from
  the App's Replicas.
- **Servers.** An Agent sends a heartbeat every 15 seconds; five minutes rides out a reboot. Right
  after the control plane starts every Server looks quiet, so the check waits until the process has
  run for five minutes.
- **Backups.** A schedule is overdue one interval after a slot, at least an hour and at most six: a daily
  schedule six hours after its slot, an hourly one after an hour. Slots from before the schedule existed
  do not count. This catches what a failed run cannot: an offline Compute, a run that never started or
  never ends. A scheduled Backup that Fastploy Backups refuses, because it is full or switched off, is
  recorded as failed and opens Backup failed.
- **Certificates.** App domain syncs already read each App domain's certificate. They record its expiry, last
  failure and error on the App domain, and a failing certificate's App domain says so instead of "Getting an HTTPS
  certificate". A sync that stops before the certificate, because the Domain lost its records or the App
  port is gone, or that fails, leaves them as they were, so the Alert stays open until a sync sees the
  certificate issued. App domains that share a certificate (one domain name, or the subdomains one label below a
  Domain) share one Alert, which links to the certificate's entry on **Domains**, where every App domain
  it serves is listed. Fastploy renews a certificate 30 days before it expires (`certificate.service.ts`), so a
  certificate within 14 days has failed to renew for two weeks.
- **Certificate causes.** The error is the one the worker recorded when the certificate's last order failed
  (`certificate.service.ts`). `certificate-cause.utils.ts` turns it into the detail's first line; Let's Encrypt's
  own answer, or the DNS problem it reported, follows under "Technical details", without the wording of the
  layers that asked it:

  | The error says | The detail says |
  | --- | --- |
  | `rateLimited`, "too many certificates" | Let's Encrypt's limit for the name was reached; Fastploy retries after the time Let's Encrypt gave |
  | "Cloudflare DNS request failed" | Fastploy couldn't publish the challenge record and is retrying |
  | `error:caa`, "CAA record for … prevents issuance" | A CAA record on that name doesn't allow Let's Encrypt |
  | "No TXT record found", "Incorrect TXT record", "not yet propagated", `unauthorized` | The `_acme-challenge` record doesn't point to Fastploy, with the CNAME to add |
  | "DNS problem", `SERVFAIL`, `NXDOMAIN`, "query timed out" | Let's Encrypt couldn't look up the name's DNS; check its nameservers |

  The rate limit and Fastploy's own challenge service add "You have nothing to change." A Compute's
  built-in domain has no records for the Organization to fix, so its Alerts name only those two causes
  and otherwise say Fastploy is retrying and there is nothing to change.
- **Volumes.** Usage is what the Monitoring page shows: what the Volume's filesystem uses while a Replica
  mounts it (`usageSamplerService.volumeUsed`), or else the blocks its image takes, from its Server's storage
  report (`volume.service.ts`). A Volume grows by itself long before it is 85% full, so the detail says what
  kept it from growing: its largest size, or its Server's room. A Volume shared into another App is measured
  once, by its owner.
- **Volume images.** Each Volume is an image on one Server's volume filesystem, which the Agent never
  overcommits: a Volume or a larger size its Server has no room for is refused when saved, and a new
  Volume goes only to a Server with room. An image the storage report lists that no Volume names is
  quarantined to `orphan/` and raises Volume at risk; its room stays taken until someone removes it.
- **One cause, one Alert.** A Server that goes quiet opens Server offline, which speaks for its Replicas: they read
  Unknown until it reports again and open no Alert of their own. A Server's restart restarts every Replica on it, but
  the restart is no crash and Replicas keep crashing needs a second crash in a row, so it opens no Alert per App. When
  an unhealthy Server goes offline, its Server unhealthy Alert closes without a "Resolved" message.

## One Alert per problem

An Alert belongs to one subject (the App, Server, backup schedule, certificate, Volume, or Compute) and
one kind. While it is open, its `openKey` column holds `kind:subject` under a unique index, so seeing the
problem again, even from two places at once, never opens a second Alert or notifies again. Resolving
clears the key; if the problem returns later, a new Alert opens and notifies.

An Alert about an App, a Volume or a backup schedule names the App's Project and Environment, as in
`/data of web (Shop · Production)`, so two Projects' `web` never read alike and email clients never
thread their Alerts together. An Alert about a Server or a Compute says which it names, as in
`Server edge-2 on Compute edge-1` or `Compute edge-1`, since a Server and its Compute may share a name.

An Alert notifies twice: when it opens and when it resolves. There are no reminders. An Alert that
stays open stays on the Alerts page, and repeating it every few hours would teach people to ignore it.
While it is open, its detail follows the problem as checks see it, such as a Volume filling further or a
later deploy failing for another reason, without notifying again.

Alerts about an App or a Compute are deleted with it. Alerts whose subject disappears otherwise (a
removed Server, a deleted backup schedule or Volume) resolve on the next check.

## Delivery

Opening or resolving an Alert queues its deliveries in the same database transaction: one per email
recipient and one per webhook that takes Alerts (recipient `webhook:<id>`).

- **Email** goes to Organization owners and admins with a verified email address. An Organization can
  turn Alert emails off for everyone, and each owner or admin can turn off their own, in **Settings >
  Notifications**. Without an SMTP server (`FP_SMTP_URL`) no email is queued. Emails carry names, times,
  the Alert's detail and a link to the subject's page under `PUBLIC_URL`, never variable values or
  credentials. An opening email gives the detail's first line as the summary and its later lines under
  "Technical details" (indented in the text part, monospace in HTML), then the App, Project,
  Environment and Compute the Alert belongs to (those it has), the Organization and when it opened. A
  resolution says when it resolved, how long it was open, and what was wrong as "Was:" with the
  summary's first sentence, so the fix advice that follows it is not repeated.
- **Webhooks**: an Organization has any number of webhooks in **Settings > Notifications**, each with a
  name, a URL, the events it sends and the Environments it covers. Every webhook that sends **Alerts**
  receives every Alert; its Environments limit only Deployment results. A failed Deployment opens a
  "Deployment failed" Alert, so owners and admins already get it by email; the webhooks add Slack or
  Discord, not a second email.

A worker sends due deliveries every minute. It claims each one before sending, so two runs never send
the same delivery. A failed send is retried after 1, 2, 4, 8, 16, 32 and 60 minutes; after eight
attempts it is given up and logged. A delivery is sent at least once: if the process stops after sending
but before recording it, it is sent again, and webhook receivers can drop the repeat by its
`Fastploy-Delivery` id. An opening that is still queued when its Alert resolves is dropped, so people
hear about it once, from the resolution. A removed recipient's delivery is dropped too, and so is a
webhook's once it no longer sends Alerts.

## Webhook messages

A webhook sends the events it was given: `deployment.succeeded`, `deployment.failed` and
`deployment.rolled_back` for Deployments of the Environments it covers (all of them when none are
chosen), and `alert.opened` and `alert.resolved` when it sends Alerts. `deployment.rolled_back` is a
rollback (`POST /api/v1/apps/:appId/deploy/:deploymentId/rollback`, or Roll back in the dashboard) that
finished; the App Deployment it made has `rollback` set. A rollback that fails is a
`deployment.failed`. Each Deployment result goes to every webhook that matches, each with its own
delivery id, and is not retried: a failed post is logged.

The webhook URL must use HTTPS and name a host on the public internet, because the control plane
sends to it from its own network. Saving refuses `localhost` and its subdomains, names without a dot,
and IP addresses outside the public internet: loopback, private networks (RFC 1918), CGNAT and
Tailscale (`100.64.0.0/10`), link-local with cloud metadata (`169.254.169.254`), unique-local and
link-local IPv6, IPv4-mapped IPv6, and the reserved, documentation and multicast ranges. Every send
resolves the host again and refuses it when any address it resolves to is in those ranges; the message
then goes only to an address that passed the check, so a DNS answer that changes in between cannot
redirect it. Redirects are not followed. A refused send fails like any other, with an error that names
the host and the address. Storage Connection endpoints and Git remotes, which the control plane also
contacts, follow the same rules (`src/server/utils/outbound-hostname.utils.ts`).

Every webhook message is a JSON `POST` with `text` for Slack, `content` for Discord, an `event`, and
structured fields. The events are `alert.opened`, `alert.resolved`, `deployment.succeeded`,
`deployment.failed`, `deployment.rolled_back` and `test`.

```json
{
    "event": "alert.opened",
    "text": "Volume almost full: /var/lib/fp-postgres of PostgreSQL (Shop · Production)\n91% of its 100 GB is used, and it is at its largest size. Raise that on the App's Storage tab, or free up space, before writes fail.\nApp: PostgreSQL · Project: Shop · Environment: Production · Compute: internal-compute\nhttps://fastploy.example/<project id>/<environment id>/<app id>/storage",
    "content": "…same as text…",
    "organization": "Acme",
    "app": { "id": "…", "name": "PostgreSQL" },
    "project": { "id": "…", "name": "Shop" },
    "environment": { "id": "…", "name": "Production" },
    "compute": { "id": "…", "name": "internal-compute" },
    "alert": {
        "id": "2f0c…",
        "kind": "VOLUME_FULL",
        "title": "Volume almost full",
        "subject": "/var/lib/fp-postgres of PostgreSQL (Shop · Production)",
        "summary": "91% of its 100 GB is used, and it is at its largest size. Raise that on the App's Storage tab, or free up space, before writes fail.",
        "technicalDetails": null,
        "detail": "91% of its 100 GB is used, and it is at its largest size. Raise that on the App's Storage tab, or free up space, before writes fail.",
        "url": "https://fastploy.example/<project id>/<environment id>/<app id>/storage",
        "openedAt": "2026-09-25T11:55:00.000Z",
        "resolvedAt": null
    }
}
```

`app`, `project`, `environment` and `compute` are `null` when the Alert has none: a Server's Alert has
only a Compute. `summary` is the first line of `detail` and `technicalDetails` its later lines, or
`null`. An `alert.resolved` message's `text` says when it resolved, how long it was open, and
"Was:" with the summary's first sentence, without the fix advice.

Each message carries three headers:

| Header | Value |
| --- | --- |
| `Fastploy-Event` | The `event` of the body |
| `Fastploy-Delivery` | A unique id; an Alert delivery keeps its id on every retry |
| `Fastploy-Signature` | `t=<unix seconds>,v1=<hex HMAC-SHA256>` |

The signature is the HMAC-SHA256 of `<t>.<raw body>`, keyed with the webhook's signing secret. Fastploy
creates the secret (`whsec_…`) when the webhook is added and keeps it when its URL, events or
Environments change; **Show signing secret** in its menu in **Settings > Notifications** reveals it to
owners and admins. Deleting the webhook and adding it again makes a new one. To verify a message, compute the HMAC over the raw bytes
you received, compare it in constant time, and refuse timestamps more than five minutes old:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret, rawBody, header, now = Date.now()) {
    const { t, v1 } = Object.fromEntries(header.split(",").map((part) => part.split("=")));
    const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest();
    const received = Buffer.from(v1 ?? "", "hex");
    const fresh = Math.abs(now / 1000 - Number(t)) <= 300;
    return fresh && received.length === expected.length && timingSafeEqual(received, expected);
}
```

## Code

- `src/server/alerts/alert.service.ts`: opening, resolving and reconciling Alerts, and queuing deliveries.
- `src/server/alerts/alert-detection.service.ts`: the scheduled checks.
- `src/server/runtime/rollout-decide.utils.ts` (`replicaProblems`) and `src/server/alerts/runtime-alerts.utils.ts`: what the Agents' reports say is wrong with a Replica.
- `src/server/runtime/volume.utils.ts`: a Server's room for Volumes and the words of Volume at risk and Server low on Volume space.
- `src/server/alerts/backup-overdue.utils.ts`: the scheduled Backup a schedule missed.
- `src/server/alerts/certificate-cause.utils.ts`: what a certificate's error means and what to do about it.
- `src/server/alerts/alert-delivery.service.ts` and `alert-message.utils.ts`: sending emails and webhook
  messages; the email's template is `src/server/emails/alert-email.tsx`.
- `src/worker/jobs/alert-monitor.service.ts`: the schedule. Checks of the database, Servers and Replicas
  among them, and sending run every minute, usage half a minute past each minute, and Volumes every 15.
- `src/server/utils/record-retention.utils.ts`: resolved Alerts, with their notifications, are deleted
  30 days after they resolved.
