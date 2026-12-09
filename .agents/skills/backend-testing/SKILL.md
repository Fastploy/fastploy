---
name: backend-testing
description: Creates and reviews Fastploy backend unit and integration tests using Vitest, PostgreSQL 18 Testcontainers, and the helpers in src/__tests__. Use when editing *.unit.spec.ts files under src/server or src/shared, integration specs under src/__tests__/integration, or when adding backend coverage, mocks, or a Prisma test database.
---

# Backend Testing

Before finishing, meet docs/code-quality.md (every function passes fallow health with real coverage; no suppressions).

Before writing a test, read docs/testing-and-ci-pitfalls.md: the kinds of failure CI keeps hitting (time windows, timing limits under load, the network, programs missing in CI jobs) and how to avoid each.

## Quick Start

- Name unit tests `*.unit.spec.ts` and keep them beside the source file.
- Name integration tests `*.integration.spec.ts` under `src/__tests__/integration/`, mirroring the path under `src/`.
- Vitest globals (`describe`, `it`, `expect`, `vi`, `beforeEach`) need no import.
- Use `@/...` imports.
- Coverage from these tests feeds `fallow health`: test the branches of every function you add or change.

## Workflow

1. Pick the test type: unit (all dependencies mocked) or Prisma integration. Servers run Fastploy's own runtime ([ADR 0034](../../../docs/adr/0034-fastploy-runtime.md)): mock `runtimeClient` or use the FakeAgent, and never add a spec that needs a real Server.
2. For unit tests, model on `src/server/deployments/deployment.service.create.unit.spec.ts` or `src/api/v1/api-index.unit.spec.ts`.
3. For Prisma integration tests, call `createPrismaTestContext('label')` inside `describe`.
4. Run the smallest relevant command first (`yarn test <path>`), then `yarn verify` while you work.
5. Iterate with `yarn verify` and the specs you change, then push and open the pull request: PR CI runs the selected unit, DOM and integration specs, the tools tests, the static checks and the e2e and visual suites the change reaches, and merges it once green. The nightly run runs every spec with coverage on Linux.

## Unit Tests

- Mock Prisma (`@/server/adapters/db.client`), Compute clients, other singleton services, filesystem, and network.
- Declare mock functions with `vi.hoisted(...)` and reference them from `vi.mock(...)` factories.
- Unit and DOM specs never reach PostgreSQL (`src/__tests__/no-postgres-setup.ts`): advisory locks become locks of the test's process, and every signal of `src/server/signals/` records what it would send, so assert one with `expect(someSignal.publish).toHaveBeenCalledWith(...)`.
- An integration spec whose code waits for the worker, such as a rollout to finish or a queued Stack operation to run, calls `listenAsTheWorker()` (`src/__tests__/worker-test.utils.ts`) after `createPrismaTestContext`. A spec that listens itself closes the connection with `closeListenConnection()` in `afterAll`.
- Use `vi.mocked()` for typed access and `vi.importActual()` for partial mocks.
- `.ts` specs run under Node in the `unit` project, which uses worker threads, so `process.chdir` is unavailable. Add `// @vitest-environment jsdom` only when the spec needs browser APIs.
- Unit and `dom` specs load `src/__tests__/no-network-setup.ts`: `fetch` to anything but loopback throws. Stub it or serve on loopback.
- Stub env with `vi.stubEnv`; if a module reads env at import time, also `vi.resetModules()` and import it dynamically.

## Integration Tests

- Integration specs run in the `integration` Vitest project in parallel, in the node environment, with a 120 s hook timeout and a 20 s test timeout, and need Docker. Tests inside one file run side by side with `describe.concurrent` only when each makes its own rows; pass `createPrismaTestContext(label, { concurrent: true })` so no test empties the tables under another.
- `src/__tests__/fixtures/runtime-rollouts/` holds the runtime's rollout scenarios, each read's facts and the verdict it gives; `rollout-decide.utils.unit.spec.ts` decides them on every pull request. Rollouts on the runtime are tested against the FakeAgent (`src/__tests__/fake-agent.utils.ts`), as `src/__tests__/integration/server/runtime/rollout.integration.spec.ts` does.
- Integration files run alongside other files, each with its own database. Use `fs.mkdtemp` directories and never bind fixed host ports.
- `createPrismaTestContext` copies the schema template that `src/__tests__/postgres-global-setup.ts` prepares once per run into a database for the file, swaps `dataAccess.client`, and truncates every table before each test. Static service imports are fine.
- Create fixtures with `createTestOrganizationAndCompute` and `createTestProjectAndEnvironment`.
- A pull request runs only the specs its changes reach through their imports (`tools/test-selection.mjs`, [Test selection](../../../docs/release-workflow.md#test-selection)). A spec that reads repository files at runtime or starts repository code in another process declares those inputs in that script's `RUNTIME_INPUTS` or `PROCESS_ROOTS`; its test fails until it does.

## Reference

See `REFERENCE.md` for examples, helper details, and commands.
