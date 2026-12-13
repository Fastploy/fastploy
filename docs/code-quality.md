# Code quality

Every change that reaches `main` must pass the pull request checks, and `main` must stay green in the nightly report. Production changes only after a verified stable release is published. This page is the bar for code written by people and agents alike: the rules below are what CI enforces or what reviews repeatedly had to fix.

## Writing code

- **Reuse first.** Search `src/` for an existing helper, component, hook, or model before writing one. Re-implementing something that already lives a few files away is the most common source of drift.
- **Standard library and platform before dependencies.** Prefer `node:fs/promises`, `node:timers/promises`, `node:util` (`parseEnv`), `AbortSignal.timeout`, `fetch`, `Intl`, `EventSource`, native inputs such as `<input type="date">`, and CSS. Add a dependency only when a few lines of code cannot do the job, and say why in the pull request.
- **No pass-through layers.** No wrapper or service that only forwards a call, no interface or factory with one implementation, no file whose only content serves a single caller, no option or parameter that every caller passes the same way.
- **Delete in the same change.** Code, exports, files, dependencies, and config that a change makes unused are removed with it. `fallow dead-code` fails otherwise.
- **Small, cohesive functions.** Split by responsibility: pure helpers in a `*.utils.ts` next to their caller, React sub-components for distinct parts of the UI, hooks that own one concern. Early returns and lookup tables beat long `if`/`switch` chains. Do not cut a function into meaningless fragments just to lower a score.
- **No backward-compatibility shims.** Fastploy has no external users yet. Replace models, environment variables, and routes outright instead of keeping old paths alive.
- **Only view models cross to the client.** API responses and streams carry the fields the client uses, filtered to what the viewer may read. Narrow the query with `select` or `omit`, or map to a view model, before the value leaves the server; never pass a raw Prisma row or an `include: { relation: true }`. Secrets, tokens, credential hashes, Deploy hook IDs, and ciphertext of any kind stay on the server. `src/__tests__/integration/server/client-data-exposure.integration.spec.ts` seeds every such column and fails when a client-facing read returns one; add new client-facing reads to it.
- **Behaviour changes are deliberate.** Refactors keep UI copy, API contracts, and error messages unchanged unless the change is the point of the work.

## Comments

The codebase has one comment style, in TypeScript, Go, shell and workflow files alike. Match it in every line you write or touch.

- **Say why, never what.** A comment states what the code cannot: the constraint, the failure it prevents, the outside behaviour it relies on, the evidence behind a number. A comment that repeats the name, the signature or the next line is deleted. Most functions need none.
- **Where it goes.** TypeScript: a `/** */` comment above the declaration it explains, on one line when one line says it. `//` appears only at the top of a module or, rarely, above a statement whose reason is not the function's. No `@param` or `@returns`: the types and names say that. Go: godoc sentences that start with the name (`// removeLeft removes what a task whose process is gone left`). Shell and workflow YAML: `#` above the step or command.
- **Plain sentences in the product's words.** Full sentences in the present tense, with the terms and capitals of [CONTEXT.md](../CONTEXT.md) (App, Server, Compute, Backup, Test restore). When the declaration supplies the subject, a short form is fine: `/** So each is told once. */` above a set.
- **Only the code as it is.** No history, plans or process: no "now", "new", "old", "legacy", "no longer" or "after the migration", and no comparison with how something used to work or with another engine (`tools/no-engine-words.mjs` refuses the engine words). No plan or slice tags, review finding codes, or pull request or issue numbers. No `TODO` or `FIXME`: unfinished work is an issue. All of that belongs in the pull request.
- **Point, don't retell.** When the reason lives in a doc, another file or a drill, name it: `docs/release-workflow.md#runners`, ``volume-relocation.service.ts `reconcileOwnership` ``, `drill 11: initdb's sync alone took 24 s`. A pointer to a doc is removed together with the doc.
- **Nothing about a real deployment.** The repository is public: no hostnames, addresses, people's names, account IDs or other details of a real install. `node tools/open-source-check.mjs` scans for them.
- **Tests follow the same rules.** The test's name carries its intent, so a test rarely needs a comment.

## Tests

- New or changed logic ships with tests that assert behaviour: returned values, rendered text, calls with their arguments, error paths, and edge cases. Tests that only execute code, snapshot padding, and skipped tests do not count.
- Unit specs live next to the code as `*.unit.spec.ts(x)`. A `.ts` spec runs in the `unit` Vitest project under Node; a `.tsx` spec runs in the `dom` project under jsdom. A `.ts` spec that needs browser APIs, such as a hook test using `renderHook`, starts with `// @vitest-environment jsdom`. Both projects load `src/__tests__/no-network-setup.ts`, so `fetch` to anything but loopback fails: stub it or serve on loopback.
- Tests that need PostgreSQL live under `src/__tests__/integration/` and run in the `integration` project in parallel. It starts one PostgreSQL server per run (`src/__tests__/postgres-global-setup.ts`), and each file gets its own database copied from a schema template that has every migration applied. It needs Docker. Code that reaches a Compute is tested against the FakeAgent (`src/__tests__/fake-agent.utils.ts`) or with mocked clients.
- Tools tests (`tools/**/*.test.mjs`) run in the `tools` project.
- Mock at adapter boundaries (Prisma client, the Agent, Cloudflare, Git providers), not the code under test.

## Suppressions

- Never add `fallow-ignore`, `@ts-ignore`, or `@ts-expect-error`, and never change thresholds, coverage scope, or `.fallowrc.json` to make a finding disappear. Fix the code.
- The one exception is a type assertion: in a `*.types.unit.spec.ts`, `// @ts-expect-error <why it must fail>` states that a line must not typecheck, such as a contract whose path and `params` differ, and the typecheck fails once the line compiles. Oxlint's `ban-ts-comment` refuses the directive in every other file.
- `biome-ignore` is allowed only for a lint false positive the rule cannot express, and must state the reason on the same line.
- `// react-doctor-disable-next-line <rule> -- <reason>` is allowed only in UI code and only when the rule's own false-positive check applies (for example a loop whose iterations must run in order because each one writes to the same resource, respects a rate limit, or depends on the previous outcome). The reason names that fact. Never add rules or files to `doctor.config.json` to silence findings; it limits React Doctor to `src/web` and nothing else.
- `oxlint-disable` follows the rule for `biome-ignore`.

## The checks

Fallow's default limits apply to every function: cyclomatic complexity 20, cognitive complexity 15, and CRAP score 30. CRAP combines complexity with test coverage (`cyclomatic² × (1 − coverage)³ + cyclomatic`), so an untested function with cyclomatic complexity 5 or more fails. There are no baselines: the whole codebase passes, and it stays that way. `fallow-type-aware` is pinned to Fallow's own version: without it, Fallow cannot confirm unused exports, types and class members with the compiler and reports them only as warnings, which pass.

Every pull request must pass, without coverage, in CI ([`tests.yml`](../.github/workflows/tests.yml), [Merge a change](release-workflow.md#merge-a-change)):

- **Types and lint:** `yarn typecheck` (which also checks `src/api`, `src/shared/api`, `src/shared/contracts` and `src/worker` with `noUncheckedIndexedAccess` through `tsconfig.api.json` and `tsconfig.worker.json`; `tools/typecheck-folder.mjs` reports only those folders' findings, since the older files they import predate the flag), `yarn lint` (Biome), `yarn lint:design`, and `yarn doctor`, [React Doctor](https://react.doctor) over the UI code (`src/web`) plus a Socket.dev check of every direct dependency. Any React Doctor finding, warning or error, fails; it runs with `--no-score`, so nothing about the code leaves the machine except the dependency names Socket checks. Before fixing a finding, read the rule's recipe at `https://www.react.doctor/prompts/rules/<plugin>/<rule>.md`; `yarn react-doctor why <file>:<line>` explains a match.
- **Dead code and complexity:** `yarn quality:static` runs `fallow dead-code` (any unused file, export, dependency, unresolved import, or cycle fails) and `fallow health` with the complexity limits over the whole project, and `fallow audit --base <commit>` fails new dead code, duplication and complexity in the changed files. These need no coverage, so CRAP is left to the nightly report.
- **Layers:** the boundaries in `.fallowrc.json` keep `src/shared` importing only `src/shared`, so the dashboard and the CLI can import any of it, and `src/api` importing only `src/server` and `src/shared` ([ADR 0029](adr/0029-engineering-workflow.md)), and `src/worker` importing only `src/worker`, `src/server` and `src/shared`: the worker never loads Socket.IO, which only the API serves ([ADR 0028](adr/0028-api-server-and-spa.md)), so `src/api/socket-io.ts` is a zone of its own and Biome refuses `socket.io` in `src/worker`. The integration and e2e tests run the worker with `e2e/support/worker-without-socket-io.mjs` preloaded, which ends it if anything it loads resolves `socket.io`. `fallow dead-code` fails an import across them, and Biome's `noRestrictedImports` refuses `node:*` and the other folders' `@/` paths in `src/shared`; a template's server-side post-create step lives in `src/server/templates/apps/<name>.builder.ts` for this reason.
- **The ratchet:** `node tools/ratchet.mjs` fails when the number of files formatting dates or numbers outside `src/shared/format`, of dashboard files that pair `formatRelativeTime` with a hand-made `formatDateTime` title instead of `RelativeTime`, of fixed waits or elapsed-time limits in tests, or of `time.Sleep` calls in Go tests rises above the count at the commit where the branch left `origin/main` (in CI, the pull request's base). No committed baseline holds the counts: a pull request that lowers one changes no other file, and the next pull request is held to the lower count once it merges.
- **What the repository publishes:** the `public` job runs `node tools/open-source-check.mjs --gitleaks` on every pull request, documentation alone included. It fails on a name of our own machines, providers, accounts or products (kept in the script only as hashes), a personal email address, a file over 5 MB, a compiled Mach-O or ELF binary, and on what gitleaks' rules find with the allowlists in `.gitleaks.toml`, which name only test fixtures and two public values.
- **The API contract:** `src/api/v1/openapi.yaml` is the committed OpenAPI document of `/api/v1`, built from the contracts in `src/shared/contracts/v1`. A unit test fails when the contracts produce another one; after a deliberate change, `yarn openapi:update` rewrites it. `oasdiff breaking` reports a breaking change against the base branch's document in the job summary, without blocking.
- **Every test the change can affect:** the `unit`, `dom`, `tools` and `integration` Vitest projects, of which a pull request runs the spec files its changes reach through their imports, the files they read and the processes they start, and every one for a change to the dependencies, the configuration, the schema or a shared test helper ([Test selection](release-workflow.md#test-selection)); the nightly run runs every spec. Every job that runs the `integration` project installs Go (`tools/ci-paths.test.mjs` and `tools/ci-programs.test.mjs` fail one without it): the [Agent protocol](agent-protocol.md)'s contract run builds the Go Agents' tests and drives them against the Agent routes.
- **The dashboard's smoke suite:** `yarn e2e`, Playwright against the production build, when anything that build or its server reads changes, or the suite itself (`E2E_PATHS` in `tools/ci-changes.mjs`; [Development environment](development-environment.md#end-to-end-tests)). The visual baselines (`yarn e2e:visual`) when the dashboard's pages, components, client code, formatters (`src/shared/format`), styles or dependencies change (`VISUAL_PATHS`). CI's `e2e` job runs both from one build (`yarn e2e:all` locally).
- **The images:** an AMD64 build of each image whose build inputs changed (`IMAGES` in `tools/ci-changes.mjs`), pushing nothing; the application image is then started and checked as a release does.
- **The workflows:** actionlint over `.github/workflows` when they change, and for Go code under `agent/` or `backup-runner/`, `go vet` and `go test -race` of both modules.
- **Oxlint's type-aware rules** (`yarn lint:oxlint`, `.oxlintrc.json`): `no-floating-promises`, `no-misused-promises`, `await-thenable`, `switch-exhaustiveness-check` and `restrict-template-expressions` are errors. Await a promise or handle its rejection; work started on purpose without waiting goes through `CatchUtils.detach`, and async work in a React event handler through `Actions.handler`. Never silence a finding with `void`.

The nightly run (`.github/workflows/nightly.yml`) runs on `main` what pull requests leave out: the static checks, both Go modules, every `unit`, `dom`, `tools` and `integration` spec with Istanbul coverage in `coverage/coverage-final.json`, the e2e and visual suites, and an AMD64 build of every image with the application image started and checked as a release does. Then it runs `yarn quality:check`: the dead-code check and `fallow health --coverage coverage`, the whole-project CRAP check. A failure opens or updates the issue "Nightly code quality report", which is fixed the next day in the code, never with a threshold or a suppression. Fallow also reads Vitest's V8 coverage, but V8 still reports negative branch counts for some `if` statements after `await`, so the report stays on Istanbul.

Releases build and check every image before they deploy; a merge to `main` releases itself ([Release and deploy](release-workflow.md#release-and-deploy)).

## While editing

- The project's Claude Code settings (`.claude/settings.json`, `tools/agent-hooks.mjs`) format each edited file with `biome check --write`. Before an agent stops, they run the typecheck, Oxlint and the `unit`, `dom` and `tools` tests related to the files changed since `HEAD`, and send failures back to the agent once, type errors in the changed files first. Both use the tools and config of the Git checkout that holds the work, so an agent in a worktree under `.claude/worktrees/` is checked with that worktree's own `node_modules`. When the agent stops again after that, it may; a tool that is not installed is skipped.
- Lefthook runs Biome and Oxlint on the staged files before each commit. Yarn runs no install scripts in this repository, so install the Git hook once per clone with `yarn lefthook install`. Git worktrees share one hooks directory.

## Before pushing a change

Use Node 26 (`.nvmrc`); some integration tests fail on Node 24. While working, the quick check is:

```bash
yarn verify
```

It runs the typecheck, lint, Oxlint's type-aware rules, the design-token check, React Doctor, `yarn quality:static`, Fallow's audit of the files changed since `origin/main`, the ratchet, and the `unit`, `dom`, `tools` and `integration` tests those changes reach (`vitest --changed origin/main`). A typical change takes about a minute. Also run `yarn agent:test` or `yarn backup-runner:test` when Go code under `agent/` or `backup-runner/` changed. Integration tests need Docker, and the Agent protocol's contract run also needs Go.

Then push and open the pull request; it merges once PR CI is green. To reproduce a nightly CRAP finding, run `yarn test:coverage` and then `yarn quality:check`. `yarn benchmark local-check` times `yarn verify`; [tools/benchmark/](../tools/benchmark/README.md) has the goals.

The checks reduce regressions. Architecture, authorization, and user experience still need review.
