---
name: backend-services
description: Creates and updates Fastploy backend services, adapters, and workers using the project's singleton, caching, authorization, and error-handling patterns. Use when editing files under src/server (domain folders, adapters, utils), src/worker, src/main.ts, or the src/api handlers that call backend services.
---

# Backend Services

Before finishing, meet docs/code-quality.md (every function within Fallow's complexity limits and, with the tests it ships, CRAP; no suppressions) and `yarn doctor` (React Doctor, zero findings).

## Quick Start

Model new code on `src/server/projects/project.service.ts`:

- One class per file with a default-exported singleton instance.
- Import sibling services and adapters as module singletons; never instantiate them.
- Scope queries by `organizationId` when the model has one.
- Throw `ServiceException` (or `FormValidationException` for field errors) for expected failures.
- Publish a live change after every committed change that open pages show.

## Service Pattern

- Put business logic in the owning domain folder under `src/server/` (`alerts`, `apps`, `auth`, `backups`, `builds`, `compute`, `config`, `connections`, `deployments`, `domains`, `jobs`, `metrics`, `platform`, `projects`, `runtime`, `stacks`).
- Keep a domain-specific helper next to its domain as `*.utils.ts`; only cross-domain helpers belong in `src/server/utils/`.
- Make public methods `async` and accept primitives or shared model types.
- Database access goes through `dataAccess.client` from `src/server/adapters/db.client.ts`.
- A Server's runtime is reached only through `runtimeClient` (`src/server/runtime/runtime-client.ts`), over its Agent's session; a Server that cannot be reached throws `ServerOfflineException`, which the API answers with 503 `compute_offline`. What a Server should run is written as rows and documents its Agent applies (ADR 0034).
- Use `dataAccess.client.$transaction(...)` when multiple writes must succeed or fail together.
- After a change open pages show, publish it: `liveChanges.publish({ topic, id, ... })` (`src/server/utils/live-changes.utils.ts`, model in `src/shared/api/live.ts`). The topic decides the rooms (`liveRoomsOf`: the App's, the Stack's, the Compute's, or the Organization's backups, domains, admins or members room) and what open queries read again (`src/shared/api/live-invalidation/<topic>.ts`). A change the schema refuses, such as a build without its `appId`, is logged and not sent. Backup and restore runs publish through `backupRunChanged`/`restoreRunChanged` (`src/server/backups/backup-live.utils.ts`).

## Adapters And Handlers

- Put external API clients in `src/server/adapters/` (Prisma, ACME, the container registry, Cloudflare DNS, API and OAuth, GitHub App, Zeeli Vault).
- Dashboard and public API mutations are contracts in `src/shared/contracts` with handlers in `src/api` (see the `api-routes` skill); a handler authorizes first, then calls the service.

## Workers

- Place cron jobs, watchers, and reconcilers in `src/worker/jobs/`. Nothing outside `src/worker` imports them (a Fallow boundary); only `src/main.ts` starts the worker, and only the process holding the worker lock runs it.
- Request code reaches the worker through the database: queue a row, then send its signal from `src/server/signals/` (one module per `LISTEN`/`NOTIFY` channel). The worker claims the row with a conditional update, so no two processes run it, and reads queued rows again after its listening connection comes back, because a `NOTIFY` sent meanwhile is lost. Handlers live in `src/worker/signals.ts`.
- The worker never loads Socket.IO, which only the API serves: `src/api/socket-io.ts` is a Fallow zone `src/worker` may not import, Biome refuses `socket.io` there, and the tests run the worker with `e2e/support/worker-without-socket-io.mjs` preloaded. A change open pages should show goes out with `liveChanges.publish(change)` from whichever process makes it, after the change is committed; the API's Socket.IO hears it through PostgreSQL (`fastploy_live_change`). Delivery is not stored and never replayed: a page that might have missed a change because a connection broke reads again instead (`src/server/utils/live-changes.utils.ts` states the guarantees), so a listener must treat a change as "read again", never count changes.
- Never keep cross-request state on `globalThis` or in memory that another process needs. For mutual exclusion across processes use `src/server/utils/pg-lock.utils.ts` (advisory locks on connections of their own) or a `KeyedQueue` with a lock prefix. Work that calls an Agent, Cloudflare or another service while it holds something takes a lease (`withLease` in `src/server/utils/lease.utils.ts`), never a transaction or a row lock (`FOR UPDATE`, `pg_advisory_xact_lock`): it reads with the plain client and writes through `lease.fenced`, which refuses once the lease was lost. The locked work gets an `AbortSignal` that aborts when the lock's connection breaks: check it before anything that must not run unheld, such as deleting data; the work then fails with a `LockLostError` anyway.
- Work the worker recovers each time it becomes the active one, and that may still run in another process, holds a session lock of its own (`fastploy:volume-move:<id>`, `fastploy:stack-deployment:<id>`), and recovery takes it with `tryWithSessionLock`, leaving alone what it cannot take.
- Register cron jobs with `scheduleService.scheduleJob(name, cron, callback)` (UTC).
- Catch and log errors inside cron callbacks; a job must not reject.
- Configure them from `startWorker` in `src/worker/main.ts`, which runs with `FP_ROLE=worker` or `all`.

## Reference

See `REFERENCE.md` for concrete examples of services, authorization helpers, caching, resource naming, and startup wiring.
