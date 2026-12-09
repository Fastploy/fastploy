# Backend Services Reference

## Service singleton pattern

Condensed from `src/server/projects/project.service.ts`:

```ts
import { Prisma, type Project } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";

class ProjectService {
    async getAll(organizationId: string) {
        return dataAccess.client.project.findMany({ where: { organizationId } });
    }

    async getByIdOrUndefined(organizationId: string, id: string): Promise<Project | null> {
        return dataAccess.client.project.findFirst({ where: { id, organizationId } });
    }

    async rename(organizationId: string, projectId: string, name: string): Promise<Project> {
        try {
            const project = await dataAccess.client.project.update({
                where: { id: projectId, organizationId },
                data: { name },
            });
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "projects" });
            return project;
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
                throw new ServiceException("A Project with this name already exists.");
            }
            throw error;
        }
    }
}

const projectService = new ProjectService();
export default projectService;
```

Rules:

- One class per file, one singleton instance, default export.
- Import singleton dependencies; do not instantiate services inside services.
- Reads go to the database; there is no server-side cache. After a committed change that open pages show, publish a live change (`liveChanges.publish`); the dashboard's queries read again (`src/shared/api/live-invalidation/`). The request's own page reads again through its contract's `invalidates`.

## Adapters

Adapters in `src/server/adapters/` wrap external APIs.

- `db.client.ts` default-exports `dataAccess`; use `dataAccess.client` for Prisma.
- `registry-api.adapter.ts` exports `RegistryApiAdapter`, constructed with the registry Server's endpoint (`registry.service.ts`).
- `acme.adapter.ts` orders certificates from the ACME directory for `certificate.service.ts`.
- `cloudflare-dns.adapter.ts`, `cloudflare-api.adapter.ts`, `cloudflare-oauth.adapter.ts`, `domain-dns.adapter.ts`, `github-app.adapter.ts` and `zeeli-vault.adapter.ts` default-export singletons.

Do not build Prisma clients in services. A Server's runtime is reached through `runtimeClient` (`src/server/runtime/runtime-client.ts`), never directly.

## Workers

Worker jobs live in `src/worker/jobs/`; `src/worker/main.ts` starts them. Keep domain logic in the domain services they call. From `backup-scheduler.service.ts`:

```ts
scheduleService.scheduleJob(`${POLICY_PREFIX}${policy.id}`, policy.schedule, (fireDate) => {
    void backupExecutionService
        .startScheduled(policy.organizationId, policy.id, fireDate)
        .catch((error) => console.error("[BackupScheduler] Database Backup failed to start.", error));
});
```

- Register cron jobs through `scheduleService` (`src/worker/jobs/schedule.service.ts`); schedules run in UTC.
- Catch and log errors in the callback (`.catch(...)` or `try/catch`); do not rethrow.
- Add the job's `configure...()` call to `configureSchedules` in `src/worker/main.ts`, and its schedule to `src/__tests__/integration/server/workers/worker-startup.integration.spec.ts`.

## Authorization helpers

Handlers in `src/api` authorize with the identity-based `ensure*` helpers in `src/server/utils/shared-authorization.utils.ts` (`ensureAuthenticated`, `ensureOrgAdmin`, `ensureReadApp`, `ensureWriteApp`, `ensureReadProject`, and the others there), or with `authorize` (`src/api/authorize.ts`). See the `api-routes` skill.

## Error handling

- `ServiceException` (`@/shared/model/service.exception.model`) for domain errors; the message is shown to the user.
- `FormValidationException` (`@/shared/model/form-validation-exception.model`) for field-level errors.
- Do not throw raw `Error` for expected failures; it surfaces as "An unknown error occurred."

## Prisma

- Schema: `prisma/schema.prisma`; shared hand-written Zod models: `src/shared/model/prisma.model.ts`.
- After schema changes, create a migration with `yarn prisma migrate dev --name <what_changed>` while `yarn dev:infra` runs, and update the matching schema in `prisma.model.ts` (see `docs/development-environment.md#database`).
- `$transaction(async (tx) => ...)` callbacks pass `tx` to services that accept it (see `environmentService.create` in `project.service.ts`).

## Resource naming

Use `ResourceNameUtils` from `src/shared/utils/resource-name.utils.ts`; do not hardcode the names.

- `toAppId(name)` → `app-{snake-name}-{8-hex}`; `toEnvironmentId(name)` → `env-...`
- `toPrivateDomain(appId)` → `svc-{appId}`
- `toConnectionPoolerId(appId)` → `pgb-{appId}`

## Layer summary

- `src/server/<domain>/` → business logic singletons and domain helpers.
- `src/worker/jobs/` → cron, watcher, and reconciler singletons; `src/worker/main.ts` starts them.
- `src/server/adapters/` → external API clients.
- `src/api/v1/` → REST API v1 handlers, bound to the contracts in `src/shared/contracts/v1/`.
- `src/server/utils/` → cross-domain helpers.
- `src/shared/model/` → shared contracts and Zod schemas.

## Process startup

`src/main.ts` runs the parts `FP_ROLE` names: `api`, `worker`, `migrate`, or `all` (the default, for development
and tests). Production runs `migrate` once per deployment, then `api` and `worker` as two containers of one image
(`deploy/docker-compose.yml`):

1. Validates the platform domain configuration (`FP_PLATFORM_DOMAIN`, `FP_CLOUDFLARE_ZONE_ID`, `FP_CLOUDFLARE_DNS_API_TOKEN_FILE`).
2. `migrate` and `all`: runs `prisma migrate deploy` in production, encrypts values migrations left in plaintext, and
   seeds the development account. `migrate` then exits.
3. `worker` and `all`: `runWorker()` (`src/worker/main.ts`) tries for the worker lock (`src/worker/leader.ts`) and
   waits as a standby while another process holds it. Holding it, `startWorker()` writes the first heartbeat, listens
   for request code's signals (`src/worker/signals.ts`), reconciles backup schedules, Stack operations and queued
   Stack deployments, recovers interrupted Volume moves, configures every schedule, and starts the Compute watches.
   Losing the lock's connection stops all of that until the lock is held again.
4. `api` and `all`: starts the Agent gateway child process (skipped when `FP_START_AGENT_GATEWAY=false`), serves
   the Fastify host (`src/api/host`: the API routes, then the dashboard), and attaches Socket.IO and the database tunnel to the same HTTP server.

For local development, use `yarn dev:stack` (see `docs/development-environment.md`).
