# Testing and CI pitfalls

The CI failures of 2026-11-02 to 2026-12-02 (100 failed workflow runs and the logs of a local pre-merge gate) come from 25 distinct causes, and 23 of them failed more than one run. Most are not new bugs: they are the same few kinds again, in a new spec or a new job. Read this before you write a test, a workflow step, or a release script. Each rule says why it exists and how to check it yourself until an automatic check does. Some incidents name test suites of the runtime Fastploy ran before ADR 0034, and that pre-merge gate; neither exists any more, and PR CI decides merges.

## Tests

### 1. Wait for a condition, never for a time window

Poll for the state the next step needs (a Replica's phase in its row, a proxy document listing the new Replica, a row's status, a recorded call) with `expect.poll` or `vi.waitFor` in TypeScript and a deadline loop around the condition in Go. No `setTimeout`, `sleep`, `time.Sleep` or `page.waitForTimeout` as the wait itself, and no "within 2 s" deadline on work the scheduler can delay.

- **Why:** the most common kind of failure in the runtime tests of the time. A crashing Replica counted ready inside a time window failed `rollout-failure` in five runs (2026-11-24 to 11-28, fixed in #317 and #326); BuildKit given 2 s to start and a registry redeploy given 5 s (#317); the physical cutover's 60 s and 120 s windows (2026-11-28 and 11-29, #350); the Go backoff test assuming 180 ms (2026-12-02, #407); worker leader election in `worker-signals` (local gate, 2026-12-01).
- **Check:** `rg -n 'setTimeout\(|waitForTimeout\(|time\.Sleep\(' <your spec>` returns nothing used as a wait. Run the spec next to load: `yes > /dev/null` once per core, or another test run beside it.

### 2. Do not assert how fast the product is unless the spec owns the machine

An assertion that limits the product's own timing (a service stops within 25 s) sits well above the measured time on a loaded runner. Never raise Vitest's default test timeout to make room; make the test wait on a condition instead (rule 1), or give a test that spawns processes or runs a whole-database operation an explicit, documented timeout as `src/cli/cli-test.fixture.ts` and `emptyTables` do.

- **Why:** `compose-stop-and-start` failed four times (35 s vs 30, 17.6 s vs 15, 13.9 s vs 10 on 2026-11-29 and 11-30; 48 s vs 25 on 2026-12-02 after #388 let it share the cluster, #401). Vitest's 5 s and 20 s defaults failed property and git-spawning tests on 2026-11-24 (three runs, #278) and again on 2026-12-02 (CLI 5.2 s vs 5 s, Prisma TRUNCATE 7.9 s vs 5 s, #402). The Go gateway's "reached within thirty seconds" failed on 2026-12-01 and 12-02.
- **Check:** search the spec for `toBeLessThan` on an elapsed time; if there is one, the limit is at least twice the slowest time you measured under load.

### 3. Tests never reach the internet

A test serves what it needs itself: a Testcontainers service, a stub of `fetch`, the fake registry (`src/__tests__/fake-registry.utils.ts`), the FakeAgent, a registry mirror. That includes code under test that fetches in the background on first use (Cloudflare's ranges, the public address, DB-IP).

- **Why:** the Railpack build test cloned github.com and pulled from ghcr.io and npm, and failed under load on 2026-11-25 (two runs, #337, #347). The Server security spec failed in the gate on 2026-12-01 when Cloudflare's ranges and 1.1.1.1 answered mid-test (`4a95e3c7`). Unit and DOM specs refuse the network (`src/__tests__/no-network-setup.ts`), and integration specs the internet (`src/__tests__/no-internet-setup.ts`, A3).
- **Check:** run the spec with the network off (Wi-Fi off, or `docker network disconnect` for a container) and it still passes.

### 4. A test starts with the state it needs and leaves none behind

Make your own rows, containers and temporary directories; never bind a fixed host port. The rules are in the [backend testing skill](../.agents/skills/backend-testing/SKILL.md#integration-tests). Vitest does not stop a test that timed out: a loop of passes goes on into the next test after `afterEach` restored its mocks and environment, so stop it on the test context's `signal` and await it in `afterEach`.

- **Why:** an ingress controller that one spec could not uninstall failed every later spec of its shard (five runs on 2026-12-01, #370). A Docker port two gates both wanted failed the image start check (local gate, 2026-12-01). The Fastploy OS updates spec's canary test timed out under load, and its passes, no longer seeing `FP_CANARY_COMPUTE_ID`, started a fleet run in the next test (2026-12-09).
- **Check:** the spec passes when run twice in a row on the same database, and beside another spec.

### 5. In e2e, wait for the result of an action before the next one

After a click that sends a request, wait for what the request changes (the URL, a toast, the saved value), not for a fixed time, and never click again "in case it did not register".

- **Why:** the sign-in helper's 2 s wait-then-retry clicked a second time after the first request had left (2026-12-02, #410); save-then-toggle and save-then-discard races (2026-11-25, #294, #308); sign out and invitation specs timing out (2026-11-24 and 11-25).
- **Check:** `rg -n 'waitForTimeout|\.click\(.*\)\s*;\s*$' e2e/` around your change; each click that sends a request is followed by a wait on its outcome.

## Environment: the Mac and the CI VMs differ

### 6. Every program a test spawns is installed in every job that runs it

When a spec or Go test runs `go`, `nft`, `ip`, `mkfs.xfs`, `incus`, `helm` or any other program, add it to the job that runs that test in `tests.yml`, `nightly.yml`, `build-release.yml` and `drill-matrix.yml`, and to the drill guest's image. The Mac has it; the CI job usually does not.

- **Why:** the commonest environment failure. `spawn go ENOENT` failed the nightly four nights running (2026-11-25 to 11-28, #348) and the old runtime's test shards three more times on 2026-12-02. `xfsprogs` was missing in `go-integration` (2026-11-28) and `nftables` and `iproute2` in the go-integration guest (2026-12-02, two runs).
- **Check:** `rg -n 'execFile(Async)?\("|spawn\("|exec\.Command\("' <your spec>`, then find the job that runs that Vitest project or Go package and confirm the setup step installs each program.

### 7. Shell scripts that sort or compare text set `LC_ALL=C`

GNU `sort`, `comm`, `join` and `uniq` follow the locale; the Mac's BSD tools and the CI VM's GNU tools order the same lines differently. In Node, compare with `<`/`>` or `localeCompare` with an explicit locale, not the default.

- **Why:** a merge script listed `.release-please-manifest.json` first on the Mac and last on CI (2026-12-01 in the gate, `d1d9d886`; again in CI run 46804713048 on 2026-12-02).
- **Check:** `rg -n '\| *sort|\bcomm\b|\bjoin\b' tools/ deploy/ infra/ setup/ .github/` shows `LC_ALL=C` on each line or exported at the top of the script.

### 8. Do not let a step change the environment of the steps after it

A tool that sets process environment variables (`NODE_ENV`, `PATH`, `TZ`, Vitest's Node API) restores them, and tests set what they read (`vitest.config.mts` sets `NODE_ENV=test`).

- **Why:** the gate's test-selection walk left `NODE_ENV=development` behind, so the e2e production build crashed and TanStack Query's devtools ran in DOM specs (local gate, 2026-12-01, #375, #377).
- **Check:** run the command with `NODE_ENV=development` and with `NODE_ENV=production` exported; the result is the same.

### 9. Under `set -o pipefail`, never end a pipe in `grep -q`

`grep -q` exits at the first match, the writer dies of SIGPIPE (exit 141), and pipefail turns a match into a failure. Capture the output first and match it (`out=$(cmd); grep -q pattern <<<"$out"`), or use `grep -c`/`grep >/dev/null`.

- **Why:** the image proof failed on a match it had found (local gate, 2026-12-01, `f67c91cd`). A4 found 18 such pipes under pipefail; they now send grep's output to `/dev/null` instead. The two in `deploy/docker-compose.yml` health checks run under `sh` without pipefail.
- **Check:** `rg -n '\| *grep -[a-zA-Z]*q' --glob '*.sh' --glob '*.yml'` in the scripts you touched.

## Shared machines

### 10. Assume another job or agent runs on the same machine

Pull request CI runs each job on a fresh hosted VM, but the CI VM, which runs the images job, the nightly run and any job a runner variable sends back there ([Runners](release-workflow.md#runners)), runs eight runners as one user, the drill runner is also used by hand, and agents run tests side by side on the Mac. Name what you create after the job (`gi-`, `drill-`, the run ID), clean up only what is yours and older than the longest job, and never share a writable cache between runners. The dependency store of the setup action (`tools/install-cache.mjs`) is shared safely: it publishes a key by renaming a finished folder and hands each job its own folders of read-only hard links; a tool that rewrites a file under `node_modules` in place then fails with `EACCES` on CI. Make it write a new file instead, or add its top-level folder to the script's `COPIED`.

- **Why:** the drill reaper deleted the guests of a drill an agent was running by hand (2026-12-02, two runs, #406). `setup-go`'s cache, unpacked over the runners' shared module cache, broke the Go link (2026-11-28, #349); its `tar: File exists` errors are still in four logs since. Two gates at once on the Mac failed database connections (`P1001`, 2026-12-01) and the timing of #381 and #383 (2026-12-02).
- **Check:** every delete in a CI or drill script filters by a prefix that only this job uses.

### 11. A cache or a runner can fail; make that loud and recoverable

A cache that serves an empty blob, or a runner the kernel stopped for memory, must fail with a message that says so and come back on its own.

- **Why:** the Docker Hub mirror served 0-byte blobs after its TTL expired and five runs of the old runtime's tests failed as ingress timeouts (2026-12-01, #370). The release VM had 8 GB and no swap; the kernel stopped the build, the runner exited 0 and systemd never restarted it (four runs on 2026-12-01, #395).
- **Check:** for a new runner service or cache, kill it and see that the job's log names it and that it restarts.

## The pipeline: workflows and release scripts

### 12. Run release scripts against the cases main will give them

A script that runs only on `main` (`bump-release.mjs`, the release build) is tested in `tools/*.test.mjs` with the inputs main produces: an earlier release without an image, a commit from before a file existed, a `gh` answer of 64 MB, a 404, a token without a permission.

- **Why:** five Release failures came from cases only main hits: release-please could not find `tools/agent-version.mjs` (two runs, 2026-11-24), a missing token permission (2026-11-25), `gh` output beyond the default buffer (2026-12-01, #382), a 404 for a gate script at an old commit (2026-12-01, #384). The release build twice migrated from a release whose image was never built (2026-11-25 and 12-02, #398).
- **Check:** your change to such a script adds a test for each input above that it reads.

### 13. A new CI job is listed everywhere jobs are listed

When you add a job to `tests.yml`, add it to the `needs` of the `ready` job (which decides the merge), to `nightly.yml` if it runs tests a pull request may skip, and to `docs/code-quality.md`.

- **Why:** the old `full` job listed every job but `go-integration`, which #334 added, so a release could ship without it (2026-12-01, `463ad241`).
- **Check:** `rg -n '<job id>' .github/workflows docs/code-quality.md`.

### 14. Declare what a spec reads or starts at runtime

A spec that reads repository files or starts repository code in another process declares it in `RUNTIME_INPUTS` or `PROCESS_ROOTS` of `tools/test-selection.mjs`, or the selection misses it.

- **Why:** `test-selection.test.mjs` failed on undeclared inputs twice (2026-11-30, 2026-12-01). The check works; run `yarn verify` before you push.
- **Check:** `yarn vitest run --project tools tools/test-selection.test.mjs`.

## Pull requests

### 15. Push, let PR CI decide, and keep stacked branches rebased

Agents iterate with `yarn verify` and the specs they changed, push, and open the pull request; PR CI decides, and `merge.yml` merges the owner's pull request once its `ready` job is green (AGENTS.md). A red job is a failure to fix, not a wait. Add `run:e2e` or `run:visual` when a change needs the suite its paths do not select, and `merge: hold` to keep a green pull request open. A pull request stacked on another one is rebased onto `main` as soon as the one below merges, with `git rebase --onto origin/main <the old base commit>`, never onto the base branch's rebased head.

- **Why:** 28 CI runs on 2026-12-01 and 12-02 show the old `local-gate` job red while heads waited for the gate queue, and shipping a fix took 80 to 150 minutes; the owner replaced the gate with PR CI on 2026-12-02. Stacked branches conflicted after merges (#347 on 2026-11-28, #380 and #393 on 2026-12-02), and a rebase onto a base branch's already-rebased head replays its old commits. Two pull requests were pushed unformatted (2026-11-24 and 11-28).
- **Check:** `yarn verify` passed on the pushed commit, `git status --short` is empty, and `git merge-tree --write-tree origin/main HEAD` reports no conflict.

### 16. A dependency update is a code change

A version bump runs the formatter (`biome check --write`) and `yarn dedupe`, and never pins an Alpine package revision that the mirror drops.

- **Why:** Dependabot's pull requests failed ten runs between 2026-11-08 and 12-01: Biome's new formatting (three), `yarn dedupe --check` (two), the Agent's version not raised (two), a pinned `postgresql18-client=18.6-r0` Alpine removed (two, #258), a PostgreSQL major in the backup runner (#305). Dependabot is back (`.github/dependabot.yml`), grouped monthly; its pull requests must pass the same CI, and a failing one is fixed on its branch.
- **Check:** `yarn verify` passes on the update's commit.

## What we saw, 2026-11-02 to 2026-12-02

Runs are failed workflow runs in CI, Release and Nightly, plus failed stages in the local gate logs (marked "gate"). "Recurs" means a new instance of the kind came after an earlier fix.

| Cause | Runs | First seen | Last seen | Recurs | Prevention |
| --- | --- | --- | --- | --- | --- |
| `local-gate` red on a pushed head (mostly heads waiting for the queue, by design) | 28 | 2026-12-01 | 2026-12-02 | yes | Rule 15; not a defect |
| Waits on a time window, not a condition (runtime tests, Go, worker) | 10 + 1 gate | 2026-11-24 | 2026-12-02 | yes | Rule 1; lint (A2) |
| Program a test spawns missing in the CI job (`go`, xfsprogs, nft, iproute2) | 10 | 2026-11-25 | 2026-12-02 | yes | Rule 6; CI check (A1) |
| Dependency update PR red (format, dedupe, Agent version, apk pin, major) | 10 | 2026-11-08 | 2026-12-01 | yes | Rule 16; own updater (#364) |
| Default test or transaction timeout under load | 4 + 2 gate | 2026-11-24 | 2026-12-02 | yes | Rule 2 |
| e2e acts before the last action finished | 5 | 2026-11-24 | 2026-12-02 | yes | Rule 5 |
| Docker Hub mirror served empty blobs, runtime test cascade | 5 | 2026-12-01 | 2026-12-01 | no (one bug) | Rule 11; #370 |
| Release or gate script breaks on main only (`gh`, permissions, missing file) | 5 | 2026-11-24 | 2026-12-01 | yes | Rule 12; tests in `tools/` |
| Elapsed-time assertion on the product under load | 4 | 2026-11-29 | 2026-12-02 | yes | Rule 2; lint (A2) |
| Go test with a tight deadline | 4 | 2026-12-01 | 2026-12-02 | yes | Rules 1 and 2; lint (A2) |
| Runner stopped for memory, never restarted | 4 | 2026-12-01 | 2026-12-01 | no (one bug) | Rule 11; #395 |
| Parallel gates overloading the Mac (`P1001`, ports, timeouts) | 4 gate | 2026-12-01 | 2026-12-02 | yes | Rule 10 |
| Container runtime not found on the Mac (OrbStack socket) | 2 gate | 2026-12-01 | 2026-12-01 | yes | Docker preflight (#385) |
| Test reaches the internet | 2 + 1 gate | 2026-11-25 | 2026-12-01 | yes | Rule 3; guard (A3) |
| Stacked pull request conflicts after a merge | 3 | 2026-11-28 | 2026-12-02 | yes | Rule 15 |
| Shared `setup-go` cache across runners | 1 + 4 warnings | 2026-11-28 | 2026-12-02 | yes | Rule 10; #349 |
| Release migrates from an image never built | 2 | 2026-11-25 | 2026-12-02 | yes | Rule 12; #398 |
| Drill reaper deletes another user's guests | 2 | 2026-12-02 | 2026-12-02 | no (one bug) | Rule 10; #406 |
| Locale-dependent `sort` | 1 + 1 gate | 2026-12-01 | 2026-12-02 | yes | Rule 7; lint (A4) |
| Environment leaking between steps (`NODE_ENV`) | 2 gate | 2026-12-01 | 2026-12-01 | yes | Rule 8; #375, #377 |
| Undeclared runtime input for test selection | 2 | 2026-11-30 | 2026-12-01 | yes | Rule 14; existing test |
| Unformatted code pushed | 2 | 2026-11-24 | 2026-11-28 | yes | Rule 15; agent hook formats |
| Browser `ERR_NETWORK_CHANGED` in e2e on the CI VM | 3 (+1 probable) | 2026-12-01 | 2026-12-05 | yes | Fixed: the VM runs several jobs at once, and each container another job starts adds an interface; Chromium on the VM fails requests in flight on every such change. On CI the dashboard suite's browser runs in the pinned Playwright image, in its own network namespace (`e2e/support/browser-server.ts`) |
| New job missing from the `full` (now `ready`) job | 1 | 2026-12-01 | 2026-12-01 | first | Rule 13; test (A6) |
| SIGPIPE from `grep -q` under pipefail | 1 gate | 2026-12-01 | 2026-12-01 | first | Rule 9; lint (A4) |

## Automatic checks

Each check below turns a rule above into a failure in `yarn verify` and PR CI, which run the `tools` project and the ratchet. Run one alone with the command given.

- **A1. Spawned programs are installed where they run** (rule 6). `tools/ci-programs.test.mjs` finds the programs specs, the test helpers they import and Go tests start (`execFile`, `spawn`, `exec.Command`, the Go tests' `run`/`mustRun` helpers and their `command -v` tool lists), maps each spec to its Vitest project and each Go file to its module, and from there to the jobs of `tests.yml` and `nightly.yml`, and fails when a job installs none of them (setup-go for `go`, the runner images' own tools, or an `apt-get install` line in the drill guest's install step). Programs every runner or guest has are listed, with the reason, at the top of the test. Run: `yarn vitest run --project tools tools/ci-programs.test.mjs`.
- **A2. No new fixed waits or elapsed-time limits in tests** (rules 1 and 2). `tools/ratchet.mjs` counts `setTimeout`/`sleep`/`waitForTimeout` used as a wait and `toBeLessThan` or `<` on an elapsed time in specs, helpers and e2e, and `time.Sleep` in Go tests; it compares them with the commit where the branch left `origin/main` (in CI, the pull request's base), and they can only fall (41, 13 and 26 on 2026-12-04). No baseline file is committed, so removing some needs no other change. Run: `yarn lint:ratchet`.
- **A3. Integration specs refuse the internet** (rule 3). `src/__tests__/no-internet-setup.ts`, loaded by the `integration` project, fails a socket or fetch to anything but loopback, private, link-local and Tailscale addresses and Unix sockets, with the host and address it tried. Docker and Testcontainers hosts named in `DOCKER_HOST` and `TESTCONTAINERS_HOST_OVERRIDE` pass; an opt-in spec run by hand against a real service (the R2 proof) names its hosts in `FP_TEST_INTERNET_HOSTS`. Run: `yarn vitest run --project unit src/__tests__/internet-guard.utils.unit.spec.ts`, and any integration spec.
- **A4. Shell lint for locale and SIGPIPE** (rules 7 and 9). `tools/shell-lint.test.mjs` reads every `*.sh` under `tools/`, `deploy/` and `infra/` and every `run:` block of the workflows, and fails on `sort`, `comm` or `join` without `LC_ALL=C` on the command or exported, and on a pipe into `grep -q` under `set -o pipefail` or a step's `shell: bash`. Run: `yarn vitest run --project tools tools/shell-lint.test.mjs`.
- **A5. (dropped.)** PR CI decides merges; there is no gate pass to require before a push.
- **A6. The `ready` job needs every job, and nightly runs every test project** (rule 13). `tools/ci-paths.test.mjs` checks that `jobs.ready.needs` lists every other job of `tests.yml`, and that the jobs of `nightly.yml` together run every Vitest project of `vitest.config.mts`. Run: `yarn vitest run --project tools tools/ci-paths.test.mjs`.
