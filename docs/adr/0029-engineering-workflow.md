# ADR 0029: Fewer, faster checks that catch more, and feedback while agents edit

Status: Proposed.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): the k3s test tier and its CI job go. Go code
adds golangci-lint, nilaway and `-race` in its integration tests; runtime tests are Go tests against a fake runtime
and real containerd, and TypeScript tests against a fake Agent.

## Context

Most code here is written by coding agents. The 0.42.1 release took hours for a one-file change. Its causes were
neither the framework nor the code:

- **The shared CI VM.** It has 16 vCPU and 31 GB, and runs 13 runners: 8 for Fastploy and 5 for other
  repositories. Fastploy alone runs up to four k3s clusters on it at once.
  - The `unit` job takes 5.5 to 9.7 min there and about 1.6 min on a laptop.
  - Its BuildKit cache was corrupt until Docker restarted.
- **The k3s suite.**
  - Every spec file boots its own cluster: 16 boots per pull request.
  - `K3S_PATHS` matches all of `src/server`, `src/shared` and the lockfile.
- **The coverage gate shapes the pipeline.** The whole-project CRAP check is the only reason for:
  - Istanbul instead of V8;
  - blob reports and path rewriting on every job;
  - the `quality` job that waits for the slowest k3s shard.
- **Dependency updates do not land.**
  - Biome 2.6 formats Markdown and damages it (it rewrote `src/__tests__` to `src/**tests**` in a skill), so every
    npm group fails.
  - `agent/VERSION` must be raised by hand, so every Go update fails.
  - Production still runs Next.js 16.4.2 with three moderate advisories.
- **Pinned Alpine package versions** break when Alpine moves (#258).
- **Shipping takes two merges** (feature, then release), and nothing re-checks `main`.

Agents also get no type or lint feedback until they run the full check: Claude Code's TypeScript plugin shows no
errors with TypeScript 7 (anthropics/claude-code#101041).

## Decision

### Feedback while an agent edits

- **Per edit, only formatting.** A `PostToolUse` hook in a project `.claude/settings.json` runs `biome check --write`
  on the edited file, about 1 s.
- **Before an agent stops.** The `Stop` hook runs the typecheck, Oxlint's type-aware rules and the Vitest tests of
  the changed files, and feeds failures back to the agent.
- **Before every commit**, for agents and people alike, **Lefthook** runs Biome and Oxlint on the staged files.
- **A ratchet** fails CI when the count of `"use server"` files, `next/cache` imports or server components rises.
  During the migration of [ADR 0028](0028-api-server-and-spa.md), agents cannot copy the old pattern.

### Checks that catch more

- **Oxlint with type-aware rules beside Biome.** It found 33 unawaited promises, 120 misused promises and two
  `Promise.all` calls on non-promises in `src`, in 11.6 s.
  - Once those findings are fixed, it blocks on `no-floating-promises`, `no-misused-promises`, `await-thenable`,
    `switch-exhaustiveness-check` and `restrict-template-expressions`.
  - The `no-unsafe-*` rules follow.
- **Fallow boundaries** enforce the layers of [ADR 0028](0028-api-server-and-spa.md):
  - `web` and `cli` import only `shared`;
  - `api` and `worker` import `server` and `shared`;
  - `server` imports `shared`.

  Biome's `noRestrictedImports` bans `@prisma/client` and `node:*` in `src/web`.
- **Stricter TypeScript:**
  - `noFallthroughCasesInSwitch`, `noImplicitOverride` and `noImplicitReturns` everywhere now (18 fixes);
  - `noUncheckedIndexedAccess` in `src/web`, `src/api` and `src/worker` from their first file, through their own
    tsconfig.
- **API contract checks:**
  - CI regenerates the OpenAPI document and fails when it differs from the committed one;
  - `oasdiff breaking` fails a breaking change to `/api/v1`.
- **Behaviour pinned before it changes:**
  - a Playwright smoke suite of the dashboard's critical flows, written now, against today's app;
  - Go-client tests of the Agent protocol;
  - fast-check property tests for parsers, sanitizers, port and cron logic.
- **One AI reviewer**, Claude Code Review, on pull requests. No second bot.

### Fewer, faster gates

- **Coverage leaves the critical path.**
  - Dead code and complexity (cyclomatic 20, cognitive 15) need no coverage and run in the `unit` job.
  - The whole-project CRAP report runs nightly and keeps one rolling issue up to date.
  - Tests run uninstrumented, and the `quality` job goes away.

  The owner decided this on 2026-11-24.
- **React Doctor checks the UI only,** which removes 57 ritual suppressions in the backend. The owner decided this on
  2026-11-24.
- **The k3s suite:**
  - one cluster per shard, with a namespace per spec;
  - two shards instead of four, so Fastploy no longer runs four clusters at once on its own CI VM;
  - `K3S_PATHS` limited to the domains those specs load.
- **The Agent version is computed and monotonic.** At release, the tooling compares the hash of `agent/` and the
  Server bundle ([ADR 0031](0031-compute-layer.md)) with the last release's. When either changed, the Agent takes
  the new platform version. When neither did, the Agent keeps its version, so Servers update only when something they
  run changed. `agent/VERSION` and its hand-bump gate are removed.
- **Shipping is one merge for code:** every merge to `main` that passes a short check on `main` (typecheck, unit
  tests) is released, and the release App merges its own release PR. The special case for release PRs in
  `tests.yml` goes away.
- **Dependencies are kept at their latest stable release,** not merely inside their ranges:
  - npm packages, Go modules, base images, k3s, and the Compute add-ons of the Server bundle (cert-manager,
    CloudNativePG, its Barman plugin, mariadb-operator, the snapshot controller and CSI sidecars, the registry);
    Traefik follows k3s;
  - release candidates and betas are not adopted, even when a registry's `latest` tag points at one, as npm's does
    for Prisma 8;
  - a major update gets its own pull request with its migration notes read, never a range bump in the batch;
  - a nightly report lists everything behind its latest release, so "latest" is checked rather than remembered.

  Starting points for the migration are in [ADR 0028](0028-api-server-and-spa.md). On 2026-11-24, 39 of 92 npm
  packages, 4 Go modules, k3s (1.37.1, latest 1.37.2) and cert-manager (1.21.2, latest 1.21.3) were behind.
- **Dependency updates:**
  - Biome is pinned exactly, and Markdown is outside its `files.includes`;
  - the minor and patch updates merge automatically as one weekly batch, released only after the previous release's
    post-deploy health check and the canary Compute passed. Since 2026-11-30 Fastploy computes the batch itself
    instead of Dependabot, whose groups each ran the full CI before the batch ran it again, and a daily security check
    opens an urgent pull request for each vulnerability with a fix
    ([Update automation dependencies](../release-workflow.md#update-automation-dependencies));
  - #256 lands first.

### Runners and images

- **CI capacity:** the CI VMs stay as they are, decided on 2026-11-24. A weekly `docker builder prune` runs on each,
  and the k3s changes above lower the load. If CI is still slow after that, more capacity is reconsidered.
- **Reproducible images:** images copy client binaries from digest-pinned images, as `backup-runner/Dockerfile`
  already does, instead of pinning package versions against a moving Alpine index.

### Backups, renewals and local development

- **Backups:**
  - the offsite copy on its own VM (`tag:fastploy-offsite`) stays, as the only copy outside Cloudflare;
  - an R2 bucket lock covers `data/` and `snapshots/` of the restic repository, not `locks/` or `index/`, which
    restic rewrites;
  - `FP_DEAD_MAN_URL` becomes required, so a stale backup pages instead of warning at release time.
- **Renewals:** the VPS, the domains and the Cloudflare and R2 accounts are monitored for expiry and failed payments.
  The previous host was lost to a lapsed card.
- **Local development:**
  - the server starts without Compute features on `.env.development` defaults, for UI and API work;
  - optional configuration is optional;
  - each developer gets their own tunnel hostname.

### Independent review during the migration

A second model, Fable 5.2 at high effort, reviews the work at fixed gates. It runs read-only with fresh context: it
gets the code, the diff and the facts, not the implementer's conclusions. Every finding is checked against the code
before anything changes, as on 2026-11-24, when its review reshaped ADR 0028.

- **Before each migration step:** it reviews the step's plan for gaps, ordering and over-engineering.
- **Before merging high-risk changes:** the Agent protocol and enrollment; authentication, sessions, CSRF and
  WebSocket origins; database migrations; backups and restore; the release pipeline; the Compute installation.
- **After each dashboard area cuts over:** it tries to break the area (authorization across Organizations, error
  paths, live updates, empty and failure states) and lists what the Playwright suite and the tests miss.
- **Before the owner's Servers are wiped and added again:** it reviews the whole Compute installation end to end,
  together with the restore runbook.
- **When a bug resists two attempts:** a second, independent diagnosis.

Routine changes are not sent to it: the gates above are where a second view pays for itself.

### Instructions

The CI layout is described once, in `tests.yml`. `docs/code-quality.md` keeps rules only. The skills are rewritten
with each area of [ADR 0028](0028-api-server-and-spa.md), and `AGENTS.md` (which `CLAUDE.md` imports) stays short. Research on agent instruction
files found that long files add cost without improving results.

## Consequences

**Gains**
- A pull request's CI should finish in the time of its slowest real test rather than of instrumentation. That is an
  estimate to measure after the change.
- Agents see formatting on each edit, and type, lint and test failures before they finish.
- Security fixes and dependency updates land weekly without hand work, behind a health gate.
- A fix reaches production with one merge.

**Costs**
- CRAP and the whole-project coverage limits stop blocking merges. A regression is fixed the next day rather than
  before merge. `AGENTS.md` and `docs/code-quality.md` change to say so.
- React Doctor no longer covers server code.

**Not adopted**
- **ESLint:** Oxlint covers it, faster.
- **dependency-cruiser, knip, Sheriff, Nx and Turborepo:** Fallow covers them, and there is one package.
- **Semgrep CE:** analyzes one function at a time, and its rules are not open source.
- **Redocly and Schemathesis:** `oasdiff` and the integration tests cover the contract, and Schemathesis brings a
  Python toolchain.
- **Mutation reports:** costly for now; revisited after the port.
- **A second AI reviewer, Context7, `llms.txt` and the Claude Code TypeScript language-server plugin:** no evidence
  they help, and the plugin is blind with TypeScript 7.

## Sources

- Oxlint type-aware linting: https://oxc.rs/blog/2026-07-22-type-aware-linting-stable
- Fallow boundaries: https://fallow.tools/docs/configuration/boundaries/
- Claude Code hooks: https://code.claude.com/docs/en/hooks
- Claude Code issue #101041: https://github.com/anthropics/claude-code/issues/101041
- Claude Code Review: https://code.claude.com/docs/en/code-review
- oasdiff action: https://github.com/oasdiff/oasdiff-action
- Agent instruction files study: https://arxiv.org/abs/2602.11988
