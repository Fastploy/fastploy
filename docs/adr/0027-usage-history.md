# ADR 0027: Usage history in PostgreSQL, rolled up by resolution

Status: Accepted.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): usage comes from the Agent's cgroup statistics
and the proxy's counters instead of the kubelet, metrics-server and Traefik. Built 2026-12-08: the sampler
reads each Server's `GET /v1/runtime/stats` and `GET /v1/proxy/stats` through the Agent gateway
(`docs/agent-protocol.md`), and the Compute's `Replica` rows name which App each container runs. The proxy keeps totals
since its start, so a restarted proxy or container counts from its start instead of going negative; a Server's CPU
and memory capacity are its facts (`ComputeNode.cpuMillis`, `memoryBytes`), and its disk is the `/var/lib`
filesystem. The proxy's latency buckets replace Traefik's. A live chart's first point reads twice, a second apart,
since the API keeps no earlier reading. The decision below describes the Kubernetes sources it replaced.

## Context

Monitoring showed usage only as it was at that moment. The control plane read CPU and memory from each Compute's
metrics API every few seconds, and the only history was the last five minutes the open browser tab had polled:
reloading the page lost it, and nothing was recorded while no one watched. There was no network, request, status
code or response time figure at all, so nobody could answer "what happened at 3 a.m." or "did this Deployment make
it slower".

The data has to be readable when a Server is down, which is when it matters most, so it cannot live only on the
Compute. It has to stay cheap at any number of Apps, and it must not add a service the control plane has to
operate: no Prometheus, Grafana or time-series database next to PostgreSQL.

## Decision

**The control plane samples each ready Compute once a minute and stores the result in PostgreSQL.**
`src/server/metrics/usage-sampler.service.ts` reads, through the Compute's Kubernetes API:

- each Server's kubelet summary (`nodes/proxy`, `stats/summary`): CPU time, memory, network bytes and disk for the
  Server and for every Pod on it;
- the Compute's Pods: which App each belongs to (the `app` label), whether it is ready, and its restarts;
- each Traefik Pod's Prometheus metrics (`pods/proxy`, port 9100): requests by status code and response time
  buckets per Kubernetes Service, which map to Apps by Fastploy's Service name `svc-<appId>`.

Counters become rates and counts by comparing two samples. Each source counts on its own (a Pod, a Traefik series),
so a restarted Pod or Traefik counts from zero instead of going negative, and a Server or App with nothing to
compare with is left out rather than drawn as idle. WebSocket connections are not counted as requests. Traefik's
response time buckets are set to 10 ms to 10 s (`RESPONSE_TIME_BUCKETS`) so the 95th percentile is meaningful.

**Rows are kept per resolution, each only as long as the chart range that reads it.** `ServerMetric` and
`AppMetric` hold one row per Server or App per interval. MINUTE rows are written every minute; every five minutes
the last two whole intervals of each coarser resolution are recomputed from the next finer one with one SQL
statement per resolution (averages, the highest minute for peaks, sums for counts, and a request-weighted 95th
percentile); every hour rows past their retention are deleted:

| Range | Resolution | Points | Kept |
|---|---|---|---|
| Live, 1 hour | 1 minute | 60 | 1 hour + 2 rows |
| 6 hours | 5 minutes | 72 | 6 hours + 2 rows |
| 24 hours | 15 minutes | 96 | 24 hours + 2 rows |
| 7 days | 1 hour | 168 | 7 days + 2 rows |
| 30 days | 6 hours | 120 | 30 days + 2 rows |

A Server or App therefore holds about 520 rows whatever its age, and a chart reads one resolution and at most 168
points. Metric rows are left out of control-plane backups: after a restore the charts start over.

**Live charts read the Compute, not the table.** The Live range adds a point every ten seconds from a sample that
is read at most once per ten seconds per Compute however many people watch it, and only while someone does.
Kubelets refresh their figures every 10 to 15 seconds, so polling faster would only repeat them.

## Consequences

- The Agent is unchanged. Disk I/O, load and temperatures need the Agent and are left for later.
- Agents and scripts read an App's history through `GET /apps/:appId/metrics` and `fastploy metrics`
  (`app-metrics-report.service.ts`), which summarize the stored rows and name what to act on at the
  Organization's usage Alert levels. There, `live` is the last 15 recorded minutes rather than a sample of the
  Compute, so reading it costs no Kubernetes request.
- The Agent's role gains `get` on `pods/proxy`; existing Computes receive it through `grantAgentAccess`. It already
  holds `pods/exec`, so it gains no access it lacked.
- Changing Traefik's buckets rolls each Server's Traefik once, the first time Fastploy applies its configuration.
- Writes are one row per Server and App per minute plus the roll-ups. When one PostgreSQL no longer carries that,
  the two tables move to a time-series store behind `metrics-history.service.ts`, the only code that reads or
  writes them, and the collector shards Computes across control-plane instances, since each Compute is sampled on
  its own.
