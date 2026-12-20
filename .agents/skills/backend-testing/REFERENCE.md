# Backend Testing Reference

## File naming and location

| Type | Suffix | Location | Example |
|------|--------|----------|---------|
| Unit | `*.unit.spec.ts` | beside the source | `src/server/builds/build.service.unit.spec.ts` |
| Integration | `*.integration.spec.ts` | `src/__tests__/integration/` mirroring `src/` | `src/__tests__/integration/server/builds/build-queue.integration.spec.ts` |

Do not use `.test.ts` for backend tests. Outside `src/__tests__/integration/`, `.ts` specs run under Node in the `unit` Vitest project and `.tsx` specs run under jsdom in `dom`. Integration specs run in `integration` (see `vitest.config.mts`).

## Unit tests

Condensed from `src/server/deployments/deployment.service.create.unit.spec.ts`:

```ts
const mocks = vi.hoisted(() => ({
    saveSpec: vi.fn(),
    openRollout: vi.fn(),
}));

vi.mock("@/server/runtime/workload-desired.service", () => ({ default: { saveSpec: mocks.saveSpec } }));
vi.mock("@/server/runtime/rollout.service", () => ({ default: { open: mocks.openRollout } }));

import { createTestApp } from "@/__tests__/app-test.utils";
import deploymentService from "./deployment.service";

const IMAGE = `nginx:1.27-alpine@sha256:${"1".repeat(64)}`;

it("keeps the runtime spec its Replicas run", async () => {
    await deploymentService.createDeployment("deployment-1", createTestApp({ containerImageSource: IMAGE }));
    expect(mocks.saveSpec).toHaveBeenCalledWith("deployment-1", expect.objectContaining({ image: IMAGE }));
});
```

Rules:

- Mock every module the unit imports that touches Prisma, a Server's Agent, the filesystem, the network, or another singleton service. The real file mocks more modules than shown; mock whatever the import chain loads.
- `vi.mock` calls are hoisted; values they use must come from `vi.hoisted`.
- A Server's runtime is a mock of `runtimeClient` (`src/server/runtime/runtime-client.ts`), or the FakeAgent (`src/__tests__/fake-agent.utils.ts`) in an integration spec.
- Use `vi.importActual()` when one export must stay real.
- Set env with `vi.stubEnv` and restore with `vi.unstubAllEnvs()` in `afterEach`. If the module reads env at import time, also call `vi.resetModules()` and `await import(...)` it after stubbing.
- Keep tests deterministic: fake timers or fixed inputs, no real clock or network.

## Prisma + PostgreSQL integration tests

`createPrismaTestContext(label)` from `src/__tests__/prisma-test.utils.ts`:

- Registers `beforeAll` (creates a database for the file from the schema template, sets `DATABASE_URL`, replaces `dataAccess.client`), `beforeEach` (truncates every table), and `afterAll`.
- The integration projects' `globalSetup` (`src/__tests__/postgres-global-setup.ts`) starts one `postgres:19.0-alpine3.24` server per project per run and runs `prisma migrate deploy` into the template database once. Tests therefore see every check constraint and partial index the migrations add, and a model change needs its migration before its tests pass.
- Returns `getDataAccess()` and `databaseUrl`.

The pattern (a real one: `src/__tests__/integration/server/projects/environment.service.integration.spec.ts`):

```ts
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import projectService from "@/server/projects/project.service";
import { liveChanges } from "@/server/utils/live-changes.utils";

describe("project.service", () => {
    const dbCtx = createPrismaTestContext("project-service");
    let organizationId: string;
    let computeId: string;

    beforeEach(async () => {
        vi.clearAllMocks();
        const scope = await createTestOrganizationAndCompute("project-service");
        organizationId = scope.organization.id;
        computeId = scope.compute.id;
    });

    it("renames a project", async () => {
        const { project } = await createTestProjectAndEnvironment("project-service", organizationId, computeId);
        const publish = vi.spyOn(liveChanges, "publish");

        await projectService.rename(organizationId, project.id, "Renamed");

        const stored = await dbCtx.getDataAccess().client.project.findUniqueOrThrow({ where: { id: project.id } });
        expect(stored.name).toBe("Renamed");
        expect(publish).toHaveBeenCalledWith({ topic: "organization", id: organizationId, kind: "projects" });
    });
});
```

## Running tests

```bash
yarn test src/server/builds/build.service.unit.spec.ts
yarn test src/__tests__/integration/server/projects/environment.service.integration.spec.ts
yarn test --project integration
yarn test:watch
yarn test:coverage && yarn quality:check
```

## Scope

Backend tests for `src/server/` and `src/shared/`. Frontend and component tests follow separate conventions.
