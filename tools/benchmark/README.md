# Benchmarks

Each benchmark measures one goal Fastploy has, compares the measurements with targets, and keeps a history of
them. A change that is meant to improve something is measured before and after, and the results are recorded
here, so a claim like "CI is faster" has numbers behind it and a later change that undoes it shows up.

```bash
yarn benchmark                          # lists the benchmarks
yarn benchmark ci-delivery              # measures and compares with the goals; exits 1 when a goal is missed
yarn benchmark ci-delivery --record     # also appends the measurements to ci-delivery/results.jsonl
```

## Benchmarks

| Benchmark | Measures | Goals |
|---|---|---|
| [ci-delivery](ci-delivery/benchmark.mjs) | GitHub Actions history: CI until green on pull requests that run the integration specs, how often CI needs a rerun, the release, and pull request opened to production. `--since DATE` (default seven days ago) and `--branch NAME` pick the runs. Needs `gh` signed in. | CI median ≤ 11 min, 90th percentile ≤ 14 min, reruns ≤ 5 %, release ≤ 7 min, lead time ≤ 25 min |
| [local-check](local-check/benchmark.mjs) | How long `yarn verify`, the check before a push, takes on this machine for the current branch, and whether it passed. | ≤ 5 min, passed |
| [postgres-restore](postgres-restore/benchmark.mjs) | Continuous PostgreSQL on this machine with Docker: PostgreSQL 18 filled by pgbench to `--size` GiB (10), its WAL streamed and a full base backup taken by the runner built from `backup-runner/` into MinIO, a minute of pgbench, the stream killed at a random moment, and the runner restoring to the end of the WAL into a new folder, as a restore's task does into a new Volume. | restore ≤ 15 min per 10 GiB, recovery point ≤ 10 s, restored rows equal the source's |

## Results

Each benchmark's `results.jsonl` holds one measurement per line, oldest first: when it ran, the commit, the
options, and the metrics. A line may carry a `note` saying how a baseline was measured.

### CI and delivery, October 2026

Before: CI took 17.5 minutes to green at the median and 36.6 at the 90th percentile, and a third of green runs
had needed a rerun; a change took 39 minutes from pull request to production, plus 17.5 minutes of local tests
before the pull request was opened. Every rerun had the same cause: a cluster spec's teardown waited for Docker to
delete its cluster, which took over a minute on a busy runner after every test had passed. The cluster specs ran in
two shards split by a hash of their paths, 13.5 and 10 minutes long.

What changed, measured on the pull request's own runs:

| Change | CI until green |
|---|---|
| Teardown no longer fails the shard; three shards balanced by duration; every job ran (12 on 6 runners) | 17.3 min |
| The jobs a server change selects; static checks moved into the `unit` job, so no job waits for a runner | 15.6 min |
| The next spec starts without waiting for the old cluster to die (10 of 15 teardowns had waited 20 s) | 13.8 min |
| Four shards on eight runners, weighted from the three-shard runs | 14.5, 13.8 min |
| Installs link only the machine's own platform binaries (CI also linked darwin and arm64, about 600 MB) | 12.5 min |

No run needed a rerun, against a third before. The check before a push, `yarn verify`, takes under a minute
for a typical change and 2.3 minutes when every test runs, against 17.5 minutes for the whole suite.

The CI goal of 11 minutes is not met yet. What is left, slowest first:

- The longest spec, `builds/build.service`, takes 6 to 8 minutes alone, so it sets the floor of its shard. Its
  Railpack build pulls `ghcr.io/railwayapp/railpack-*` from the internet on every run: the runner VM caches only
  Docker Hub, and BuildKit inside the test cluster does not use that cache.
- Every job installs its dependencies afresh (30 to 90 seconds when they all start together), because jobs never
  share a `node_modules` (see [code quality](../../docs/code-quality.md)).
- Run-to-run noise of a minute or two: other repositories' runners share the CI VM, and the production image
  build runs beside the tests.

### Continuous PostgreSQL restore, December 2026

Measured when Continuous PostgreSQL moved onto Fastploy's runtime, on a 10-CPU, 32 GiB Mac with
OrbStack, MinIO on the same disk: a 9.98 GiB pgbench database (scale 683) restored to the end of its WAL in 0.72
minutes, 43 seconds for the base backup and a minute of pgbench's WAL replayed, and the restored rows equalled the
source's up to the last one restored. Its full base backup took 0.7 minutes and stored 0.46 GiB: pgbench's rows
compress far better than most data, so a database of the same size whose base backup stores more takes longer to
download, and the drill (DR-32) measures it against R2. The recovery point, the time between the last transaction
the source committed and the last one the restore brought back after the stream was killed at a random moment, was
4.94 seconds; the integration spec `postgres-continuous-backups.integration.spec.ts` measured 0.5 to 5.4 seconds over
eight runs. Both are bounded by the runner uploading the WAL segment in progress every 5 seconds, from a spool it
looks at every second.

## Adding a benchmark

Create `tools/benchmark/<name>/benchmark.mjs` exporting:

- `title`: one line naming what is measured.
- `goals`: `{ metric, label, target, unit, lowerIsBetter }` for each goal. A goal is met at or below its target,
  or at or above it with `lowerIsBetter: false`. A metric that measured nothing (`null`) misses its goal.
- `measure(options)`: returns `{ metrics, details }`, where `metrics` maps each goal's `metric` to a number and
  `details` are lines printed after the goals. It receives the command line's `--since` and `--branch`.

Keep the logic that turns raw data into metrics in a pure function with a test beside it
(`tools/benchmark/<name>/benchmark.test.mjs`, run by the `tools` Vitest project), and keep `measure` to fetching the
data. Then add a row to the table above, run it with `--record` for a baseline before the change it measures,
and again after.
