# Monitoring

Fastploy records the usage of every Server and App once a minute and keeps it for 30 days. You see it as charts in the dashboard, get an Alert when it stays too high, and read it from the CLI or the REST API, which is how a coding agent finds out why an App is slow, restarts or runs out of memory.

## What Fastploy records

| For | Measures |
| --- | --- |
| Each Server | CPU and memory against what the Server has, its disk, and its network traffic |
| Each App | CPU and memory against its limits, network traffic, ready Replicas, restarts, and the space its Volumes use |
| Each App people reach through a domain | Requests per minute by status (2xx, 3xx, 4xx, 5xx), and response times: the average and the 95th percentile |
| Each App with [traffic protection](domains.md#traffic-protection) | Requests it refused before they reached the App: rate limited (429) and from an address not allowed (403). The App's own 429 and 403 answers count as 4xx requests, not here |

An App with App domains [through Cloudflare](domains.md#with-cloudflare) also shows **Cloudflare traffic** beside its charts: the requests Cloudflare answered for those hostnames over the range, how many came from Cloudflare's cache, and how many Cloudflare blocked or challenged. Fastploy reads them from Cloudflare's analytics, at most once a minute. Cloudflare's plan for the zone decides how far back they reach; on the Free plan a long range shows the most recent part the plan keeps, and the chart says how many hours that is. Reading them needs the Cloudflare connection's Analytics permission; without it the card offers to reconnect Cloudflare.

An App's figures are all its Replicas together. Its CPU and memory limits apply to each Replica, so with three Replicas the chart's limit line is three times the limit, and Fastploy compares each Replica's share with the limit.

## Charts

**Monitoring** in the sidebar charts every Server, for all Compute or one. An App's charts are under **Usage** on its Overview tab, with a line for each Deployment that started in the range; hover one to see its commit.

Pick a range above the charts. Live polls the Compute; every other range reads the recorded usage and shows 60 to 168 points:

| Range | One point covers |
| --- | --- |
| Live | The last 15 minutes, refreshed as new usage arrives |
| 1h | 1 minute |
| 6h | 5 minutes |
| 24h | 15 minutes |
| 7d | 1 hour |
| 30d | 6 hours |

A longer range averages each point, so a short spike shows lower on the 7d chart than on the 1h one. The peaks the CLI and the REST API report keep the highest minute.

Times, here and everywhere in the dashboard including logs, show in your browser's time zone. Choose UTC instead under **Settings**, **Account and security**, **Time zone**. Alert details and emails are written once for everyone, so their times are in UTC.

## Usage Alerts

An Alert opens when usage stays at or past a level for a number of minutes, and resolves once it falls under nine tenths of that level. Owners and admins change each level and window, or turn a kind off, under **Settings**, **Notifications**, **Usage Alerts**.

| Alert | Opens by default when |
| --- | --- |
| Server CPU | It averaged 90% or more of the Server's CPU for 10 minutes |
| Server memory | It averaged 90% or more of the Server's memory for 10 minutes |
| Server disk | The disk was 85% or more full for 5 minutes |
| App CPU | An App with a CPU limit averaged 90% or more of it per Replica for 10 minutes |
| App memory | An App with a memory limit averaged 90% or more of it per Replica for 5 minutes |
| Failing requests | 5% or more of an App's requests failed with a 5xx status over 5 minutes |
| Slow responses | The 95th percentile of an App's response times was 2 seconds or more for 10 minutes |

Failing requests and slow responses need at least 20 requests in the window, so a few unlucky requests to a quiet App do not alert. An App without a CPU or memory limit never opens those two, and previews never alert. A Server or App Fastploy could not read for the whole window is not judged, so an open Alert stays open rather than resolving. Alerts reach owners and admins by email and any [webhook](notifications.md#webhooks) that sends Alerts.

## From the CLI

`fastploy metrics` prints a service's usage over a range, what is worth acting on, and where to look next:

```sh
fastploy metrics web --range 24h
```

```text
web, the last 24h (96 of 96 points, 15 min each)

CPU        now 0.42 cores · avg 0.36 cores · peak 0.94 cores (94% of 0.5 cores per Replica)
Memory     now 820 MB · avg 760 MB · peak 996 MB (97% of 512 MB per Replica)
Network    in 12 KB/s · out 85 KB/s on average
Replicas   2 ready · 3 restarts
Requests   340/min · 489,600 in all · 0.4% 5xx · 2.1% 4xx
Responses  95th percentile 420 ms (slowest 2.3 s) · average 95 ms

Deployments: 3f2a9c1 2026-10-23 14:02 UTC (APPLIED)

warn  Memory peaked at 97% of its 512 MB limit per Replica, and averaged 74%. A Replica that reaches the limit is stopped and restarted: raise resources.memoryLimit, or find what keeps growing.
warn  3 restarts in this range. The logs before each say why; memory at its limit and a failing health check are the usual causes.

Next: fastploy logs web --since 24h
```

- `--range` takes `live`, `1h`, `6h`, `24h`, `7d` or `30d`; the default is `1h`.
- `--deployment` compares the hour before a Deployment with the hour after it, to answer "did this deploy make it slower?". It takes `latest`, a Deployment ID, a commit or an image tag.
- `--json` prints one document with the `summary`, `findings`, `deployments` and `comparison`; `--points` adds every point the charts draw.
- It only reads, so a Read key is enough.

The findings use your Organization's usage Alert levels, so the CLI and the Alerts agree. When the range holds a Deployment, they also say what got worse after it, such as "After the deploy of 3f2a9c1, the 95th percentile response time went from 120 ms to 900 ms." `fastploy doctor` lists each service's open Alerts, with the command that shows more.

## From the REST API

`GET /api/v1/apps/{appId}/metrics?range=1h` returns what `fastploy metrics --json --points` prints: the summary, findings, Deployments and every point. Add `deploymentId` for the comparison around one Deployment. A Read key works. Times are UTC; `limits` are one Replica's, in cores and bytes, and `stepSeconds` is how long each point covers.

```sh
curl "https://app.fastploy.com/api/v1/apps/$APP_ID/metrics?range=24h" \
  -H "Authorization: Bearer $FASTPLOY_TOKEN"
```

## With a coding agent

The Fastploy [agent skill](agents.md) tells your agent to measure before it changes anything: `fastploy metrics` for the numbers and findings, `fastploy logs` around the bad moment, then a fix such as a higher memory limit, more Replicas or a faster query, and after the deploy `fastploy metrics --deployment latest` to show what the fix changed.
