# ADR 0028: One API for everything, the dashboard as a single-page app, and the worker in its own process

Status: Accepted. Built: the Fastify API, the single-page dashboard and the worker in its own process.

Amended by [ADR 0034](0034-fastploy-runtime.md) (2026-12-04): the areas that sat on Kubernetes (Compute and
Servers, database settings, volumes, backups) converted once, directly on the runtime, instead of being rebuilt after
the cut; the first Agent routes were deleted rather than moved, and the mesh controller left the host's budget.

## Context

Shipping a fix felt heavy, and the platform should be ready to run on more than one server. We measured the
repository on 2026-11-24, audited it, and checked the current state of each option. Fastploy has no external users
yet, so the dashboard's routes, contracts and data can change outright. The Agent protocol is redesigned in
[ADR 0031](0031-compute-layer.md) before the owner's Servers are added again, and frozen from then on.

### What we measured

| Step | Time |
| --- | --- |
| Typecheck (TypeScript 7, already native) | 6 s |
| Biome, design tokens, React Doctor, Fallow | about 13 s together |
| `unit` / `dom` Vitest projects, locally | 29 s / 50 s |
| The same `unit` CI job on the shared CI VM | 5.5 to 9.7 min |
| `next build` compile | 11.5 s |
| CI on a pull request, median of 39 green runs | 10 min (p90 22, max 35) |
| CI critical path | four `integration-k3s` shards, 8 to 11 min each, one k3s cluster per spec file |
| Release | about 8 min |

The framework is not the bottleneck. The teams with published wins from leaving Next.js (Railway, Lovable,
Inngest) started from Next.js 16.2 or earlier and builds of ten minutes or more; ours compiles in 11.5 s. Delivery
is slowed by the CI VM and the pipeline, which [ADR 0029](0029-engineering-workflow.md) addresses.

### What is heavy in the architecture

- **Three APIs.**
  1. The dashboard uses 251 exported Server Actions in 43 files, used from 208 components, plus 74 server
     components, 37 of them pages reading the database, plus 48 Next route handlers.
  2. The CLI and integrations use 70 REST v1 routes through `apiRoute` (`src/server/utils/api-response.utils.ts`).
     It already gives each route a method, a path, Zod schemas, `problem+json` errors and an OpenAPI document. Its
     types are erased at line 88 (`route as unknown as ApiRoute`).
  3. The Go Agent on customer Servers uses about 14 paths under `/api/agent/*` and `/api/node-agent/*`, including
     long polls, artifact streams and a terminal WebSocket.

  Authorization is written in three styles: the dashboard's, the API's, and the operator console's
  (`requireReader`, `requireManager` and `requireOwner` with `getPlatformAdminSession`).
- **Next.js reaches deep:**
  - 75 files use its cache tags and revalidation, and Next.js 17 makes Cache Components the default, which forces a
    migration of that layer;
  - 51 files pin singletons on `globalThis`, because the custom server and Next.js load modules separately;
  - Server Actions run one at a time per client, and their IDs rotate between deployments;
  - the custom server is documented as a last resort;
  - Next.js publishes security releases monthly, and production runs 16.4.2, which three moderate advisories affect.
- **One process runs the UI, the API, the workers and 24 in-process schedules.** Live dashboard updates go through
  an in-memory `EventEmitter` (`src/server/utils/live-changes.utils.ts`), and `/api/health` reads watch and job
  state from that same memory.
- **Next.js-specific code is smaller than it looks.** Of the 50,309 lines in `src/app`, 35,747 are in
  `"use client"` files that port nearly as they are. About 14,500 lines are server-coupled: server components,
  actions and route handlers. The hidden cost is the 32,510 lines of specs in `src/app`, of which 143 files mock
  `next/*` or action modules.
- **The Agent gateway is the public edge.** It listens on :3850, keeps the Agent tunnels and proxies everything else
  to one upstream (`AppUpstreamURL`), today the Next.js server.

### The options as of 2026-11

- **HTTP framework**
  - Fastify 5 is stable with backported security fixes, `@fastify/static`, and `inject` for tests without a network.
  - Hono 4's v5 release candidate brings breaking changes.
  - NestJS, Encore.ts, Elysia, Effect and AdonisJS each replace either the service model or Zod.
- **API contract and client**
  - `openapi-typescript` has been frozen since 2026-09-19, and `ts-rest` was archived on 2026-10-26.
  - oRPC 2 is in beta, and tRPC's OpenAPI support is in alpha.
  - The repository's own `apiRoute` already has most of what they offer.
- **TanStack**
  - TanStack Start has been stable since 2026-10-13. Its server components are experimental, it has no WebSocket
    API, and it brings a server runtime.
  - TanStack Router is the same router without the server.
- **Data**
  - Prisma 8 is a release candidate that changes the schema language and the query API; Drizzle 1.0 is a release
    candidate too.
  - Prisma 7 receives fixes for 18 months after Prisma 8 ships.

## Decision

### One API: `apiRoute` is the contract

- **`apiRoute` stays the contract,** typed end to end:
  - its erasure at line 88 is fixed, so each route keeps its literal method, path and schema types;
  - it accepts session identities beside API keys (`RequesterIdentity` already has `type: "session"`), through one
    authorization helper that also covers the platform roles of the operator console;
  - list routes page by cursor and take their filters as typed query parameters. The operator console's lists of
    Organizations, Users and Computes are unpaged today, and its audit log stops at 500 events.
- **Each route splits into a contract and a handler.** Today an `ApiRoute` holds its handler beside its schemas
  (`api-response.utils.ts`). The contract (method, path, schemas, permission) lives in `src/shared`, so `web` and
  `cli` can import it, and `src/api` binds the handler to it.
- **A small typed client** is derived from the contracts, with no code generation. The dashboard and the CLI
  share it.
- **Two prefixes, one route type:**
  - `/api/app` is what the dashboard needs, with no stability promise;
  - `/api/v1` is the public API, whose breaking changes CI checks ([ADR 0029](0029-engineering-workflow.md)).

  The OpenAPI document keeps coming from the same routes.
- **Server Actions, Next's cache tags, `revalidateTag`, `unstable_cache`, `/api/internal/cache-flush` and the
  `globalThis` singletons are deleted, not ported.** TanStack Query invalidation replaces them on the client.
- **The Agent protocol is [ADR 0031](0031-compute-layer.md)'s.**
  - It is versioned, on its own hostname, separate from the dashboard's routes.
  - Generation 1's Agent routes are deleted, since no Server runs them (amended by ADR 0034); protocol 1's routes
    are Web-standard handlers in `src/api/agent/v1`, pinned by tests that drive the Go client against them.

### The HTTP server: Fastify hosting Web-standard handlers

- Route handlers stay Web-standard, `Request` to `Response`, as `apiRoute` and Better Auth already are. **Fastify 5**
  hosts them through one adapter. It also serves the dashboard's static files, mounts Socket.IO on its server, and
  carries rate limiting, logging and graceful shutdown. A handler never depends on Fastify, so changing the host
  later would touch one file.
- The **Agent gateway stays the public edge**, and its upstream becomes the Fastify server. Every request reaches the
  same origin, so cookies stay same-origin.

### Security

- **CSRF:** cookie-authenticated routes accept only JSON bodies, check `Origin` and `Sec-Fetch-Site`, and rely on
  `SameSite` cookies. Socket.IO and every WebSocket upgrade check the `Origin`, as Socket.IO's `allowRequest` does
  today. The terminal is a root shell on a customer Server.
- **Sessions:** Better Auth keeps them in PostgreSQL. Its cookie cache is on with a 5-minute `maxAge`
  (`better-auth.ts`), and only a `GET` on the API pipeline reads it (unless its contract says `cache: false`): a
  revoked session can keep reading for up to 5 minutes, a trade-off accepted for speed. Every write, every operator
  request, every stream and socket handshake, the operator step-up, and every legacy Server Action, server component
  and route read the database (`disableCookieCache`). Amended on 2026-11-24 after the step 2 plan's review: caching
  writes would let a revoked session act. The legacy reads also skip Better Auth's refresh unless the session is due
  to be extended (`readFromDatabase`), since the cookie that refresh sets would make Next re-render the page on every
  Server Action. A cached read still finds no membership for a suspended person, which the database query checks.
  One exception stays: Better Auth's own routes under `/api/auth` that change only the signed-in person's own state
  (`update-user`, `organization/set-active`, `organization/accept-invitation`) authenticate with its
  `sessionMiddleware`, which may read the cookie cache, so a session revoked in the last 5 minutes can still make
  them. Each checks what it changes against the database (the membership, the invitation), and its sensitive routes
  (changing the password or email, two-factor, revoking sessions) use `sensitiveSessionMiddleware`, which reads the
  database.
- **Operator requests** also re-check, inside the action's transaction, that the operator is not suspended or deleted
  and still has two-factor sign-in, as `requireCurrentOperator` does today and `platformSettingsAction` does not.
- **The operator's two-factor confirmation** is a cookie limited to `Path=/operator` today
  (`operator-step-up-cookie.utils.ts`). Its operator routes live under `/api/app/operator`, and the cookie's path
  follows them. A confirmation is spent only after the request has passed validation and the service's own rules, so
  a refused action no longer costs a code.

### The worker process

- **`src/worker` is the second entrypoint of the same image:** `fastploy api` and `fastploy worker`.
  - The worker runs the reconcilers, watches and in-process schedules.
  - It also runs startup recovery: `volumeMoveService.recoverInterrupted()` and `stackLifecycleService.reconcile()`.
- **One active worker:**
  - the worker that holds a PostgreSQL advisory lock is the active one;
  - a second worker started beside it waits as a standby;
  - the 24 schedules stay in process (`schedule.service.ts`).
- **The API stays stateless:**
  - the seven places where request code reaches worker memory go through database rows or `LISTEN`/`NOTIFY`
    instead: `stack.service.ts`, `compute-decommission.service.ts`, `backup-policy.service.ts`, three in
    `src/app`, and `liveChanges.publish`;
  - a second API instance needs no further code.
- **Live changes cross the processes through PostgreSQL:** either process calls `liveChanges.publish`, which sends
  `NOTIFY fastploy_live_change`; the API's Socket.IO `LISTEN`s and emits to the change's room. The worker never loads
  Socket.IO (a Fallow zone, a Biome rule, and a preload in the tests that ends a worker which does). Changes are not
  stored, so none is replayed; each connection that can lose one makes the pages read again instead:
  - the API's listening connection: once it is back, every open room hears a change that makes its pages read again;
  - a page's socket: the server answers each `subscribe` with `joined`, `refused` or `failed`; the page asks again
    for a room whose join failed or went unanswered, with a growing wait, and reads what a room covers once it is
    joined, on its first connection, for a room joined later, and after a reconnect, then after a pause of up to 3 s
    of its own so pages do not all read at once, and only once the tab is visible;
  - the publisher's sending connection: a send that fails goes once more on a new connection, within 10 s per try.
  So a page misses no change committed after its room was joined, short of a publisher that cannot reach PostgreSQL
  twice in a row. A change may arrive twice, when its first send went out after all, or with a read-again change;
  each only makes the page read the same state again, and a burst within 300 ms reads once.
- **A signal can arrive twice** on every channel, since a send is tried twice, but never out of the order one process
  sent it in. Each listener takes a repeat as it comes: the worker claims rows with conditional updates and follows a
  rollout once, reconciles and live changes read state again, and the live status stream announces a failure once.
  Signals from two processes keep no order between them; the Compute watches' minute reconcile undoes a `start`
  that arrives after another process's `stop`.
- **Database migrations** run in a one-shot `migrate` step before either role starts, not at boot.
- **Health and observability:**
  - the worker writes a heartbeat row, and `/api/health` reads that row and the database instead of memory;
  - the dead-man ping moves to the worker;
  - logs are JSON with request, Organization and Compute IDs.

Running several workers or several API instances is [ADR 0030](0030-multiple-instances.md), deferred until a second
host exists.

### The dashboard

- **A Vite 8 single-page app** with TanStack Router (file-based, typed routes and search params) and TanStack Query.
- **The components move as they are:** shadcn/ui, Tailwind v4 tokens, react-hook-form with Zod, Zustand. The form
  helpers (`SettingsFormCard`, `ActionFormDialog`, `useFormActionResult`) are rebuilt on the typed client.
- **No server rendering.** Every page sits behind sign-in. TanStack Start stays a small step away, because it uses
  the same router.
- **Realtime stays on Socket.IO** and the existing SSE routes, fed by `LISTEN`/`NOTIFY` across processes.
- **A live change refetches only the queries it concerns.**
  - Today `useLiveRefresh` (`src/frontend/hooks/use-live-refresh.ts`) answers every change with `router.refresh()`,
    300 ms after the last one in a burst. During a rollout that re-renders the page's whole server-component tree
    several times while panels animate, which is the likely cause of panels briefly overlapping during Deployments.
  - With TanStack Query, the change invalidates the affected query keys, and React updates the same components in
    place.
  - The App area converts early in step 2, so this lands before the cut.

### Repository layout

One package. Folders under `src/`, with the layers enforced by Fallow boundaries
([ADR 0029](0029-engineering-workflow.md)). The domain services do not move, so 131,000 lines of tests keep their
imports and mocks.

```text
src/
  server/     domain services and adapters, unchanged (no HTTP)
  shared/     Zod models, the route contracts, the typed client
  api/        the Fastify host, the route modules, auth, Socket.IO
  worker/     the worker entrypoint, the leader lock, reconcilers and schedules (from src/server/workers)
  web/        the Vite SPA: routes, features, components (from src/app, src/components, src/frontend)
  cli/        the fastploy CLI
prisma/  agent/  backup-runner/  e2e/  deploy/  infra/  setup/  tools/  docs/
```

| Folder | May import |
| --- | --- |
| `web` | `shared` |
| `cli` | `shared` |
| `api`, `worker` | `server`, `shared` |
| `server` | `shared` |

Splitting into workspace packages is revisited only if a part needs its own release cycle.

### What stays

- the services in `src/server/<domain>` (about 67,000 lines);
- **Prisma 7.10**, until Prisma 8 is stable. Prisma 8 is still a release candidate (8.0.0-rc.35 on 2026-11-24),
  even though npm's `latest` tag points at it. It changes the schema language and the query API, so it is adopted in
  its own step once it is stable, not mixed into this migration;
- PostgreSQL;
- Better Auth, Socket.IO and the shared Zod models;
- the Go Agent and backup runner;
- Vitest, Biome, TypeScript 7, Node and Yarn (see "Package manager and runtime" below).

### Package manager and runtime

**Yarn 4 and Node stay.**

- **Package manager.** On 2026-11-24, with warm caches and no `node_modules`, a reinstall took about 9 s with Yarn,
  2 s with pnpm 12 and 1.25 s with Bun 1.4.5. That is seconds of a CI run whose time goes elsewhere.
  - Bun migrates the lockfile faithfully, but Dependabot does not send security updates for `bun.lock`, and Bun has
    open bugs where development dependencies leak into production installs.
  - If Yarn is ever replaced, pnpm is the candidate: Dependabot security updates, `pnpm deploy`, and equivalents of
    `enableScripts: false`, `npmMinimalAgeGate: 3d`, range-scoped resolutions and `patch:`. Fastploy's dependency
    updates come from Dependabot again since 2026-12-02 (`.github/dependabot.yml`), which supports both.
- **Runtime.** Bun cannot run the control plane today.
  - `@kubernetes/client-node` 2.0 passes the cluster CA and client certificates through an undici dispatcher.
    Bun replaces `undici` with a shim that has no dispatcher (oven-sh/bun#17799, open; `Agent.dispatch` is undefined
    on Bun 1.4.5).
  - Long-running Bun servers also have open crash and memory-growth bugs (#46993, #49522).
  - Bun has no LTS, and neither Fastify nor client-node supports it.
- **Test runner.** Vitest's projects, mocks, sequencer and jsdom do not carry over to `bun test`.
- **CLI.** A spike compares `bun build --compile` with Node's `node --build-sea`. Either produces one executable per
  platform, so customers need neither Node nor npm. The spike measures binary size, cold start, the CLI tests run
  against the binary, and the signed update flow.

Bun is owned by Anthropic, which also makes the models that wrote this ADR. The recommendation rests on measurements
and the cited issues, not on that.

### Versions

Every dependency starts at its latest stable release, under the rule in [ADR 0029](0029-engineering-workflow.md).
Checked on 2026-11-24:

| Used by this ADR | Version |
| --- | --- |
| Fastify, `@fastify/static`, `@fastify/websocket` (the Server terminal and the CLI's database tunnel) | 5.12, 10.1, 11.3 |
| Vite, `@vitejs/plugin-react` | 8.3, 6.3 |
| TanStack Router, its Vite plugin, TanStack Query | 1.170, 1.169, 5.108 |
| Playwright, `@axe-core/playwright` | 1.65, 4.14 |
| fast-check | 4.11 |

React 19.3, Zod 4.6, TypeScript 7.0 and Socket.IO 4.8 are already the latest. Of the 39 npm packages behind on
2026-11-24, before step 2:
- Next.js goes to 16.4.6 in step 0, and then leaves with the cut;
- Prisma stays on 7 (above);
- three major updates, each in its own pull request: `@hookform/resolvers` 7, `@xyflow/react` 13 and jsdom 31;
- 34 minor and patch updates in the weekly batch, among them Better Auth 1.7.27, Vitest 5.1, Biome 2.6, Vite 8.3.8,
  Fallow 3.48 and the AWS SDK.

Node goes to 26.13 and Go to 1.27.4, and the build images move from Debian bookworm to
trixie.

## Migration

Each step ships on its own, with one dashboard shell at every point.

0. **Delivery fixes** from [ADR 0029](0029-engineering-workflow.md), and the Next.js security update.
1. **Pin behaviour before changing it.**
   - A Playwright smoke suite of the dashboard's critical flows runs against today's app.
   - Go-client tests pin the Agent protocol.
   - A ratchet in CI fails when the number of `"use server"` files, `next/cache` imports or server components rises.
2. **API first, inside Next.js, area by area.**
   - Session auth, the typed client and TanStack Query come first.
   - Then settings and integrations convert first, to prove forms, errors and auth.
   - Then the rest, one area per pull request: projects and Environments, Apps and Deployments, Compute and
     Servers, domains and routes, backups, security, monitoring and Alerts, the operator console.
   - Compute and Servers, database settings, volumes and backups convert once, directly on
     [ADR 0034](0034-fastploy-runtime.md)'s runtime and straight to their approved screens, before the cut (amended
     by ADR 0034).
   - In each area, Server Actions and server-component loaders become `/api/app` routes; the pages call them through
     TanStack Query; the actions, loaders and cache tags are deleted in the same change.
3. **The worker process,** in parallel with step 2:
   - the worker-memory call sites and live changes move to rows and `LISTEN`/`NOTIFY`;
   - the leader lock, the heartbeat, the `migrate` step and startup recovery follow.
4. **One mechanical cut,** once `src/app` holds no server code:
   - the pages move to TanStack Router under Vite, with a codemod for the 53 `next/link` and 81 `next/navigation`
     imports;
   - Fastify takes over the HTTP server and the gateway's upstream, hosting the same handlers, with the Agent routes
     unchanged;
   - Next.js, its config and its workarounds are deleted (`tsconfig.server.json`, `tsc-alias`, the server globals,
     `/api/init`, `/api/internal/cache-flush`, the cache utilities).

Each area's skills and docs are rewritten in the same change as its code.

## Decisions settled before step 2

- **Contract:** `apiRoute`, `problem+json` errors, `/api/app` without a stability promise and `/api/v1` with one.
- **Auth:** same origin through the gateway, `Origin` and `Sec-Fetch-Site` checks, JSON-only bodies, `SameSite`
  cookies, a cookie-cache `maxAge` of 5 minutes for `GET` only (above).
- **Budget on the 8 GB host:** memory per role (API, worker, PostgreSQL), and PostgreSQL connections =
  pool × processes + one direct connection per `LISTEN` and per advisory-lock holder.
- **Operations:**
  - the one-shot `migrate` step;
  - which recovery runs in which role;
  - the heartbeat-based health check;
  - JSON logging with IDs;
  - Socket.IO and WebSocket origin checks.

## Consequences

**Gains**
- One API for the dashboard, the CLI and integrations, typed end to end. A feature is written once.
- The Agent protocol is protected by tests, not by care.
- The API is stateless and the worker owns all background work, so a second host means only
  [ADR 0030](0030-multiple-instances.md).
- The image no longer runs `next build`, and Next.js's caching migrations, security cadence and custom-server mode
  leave the control plane.

**Costs**
- About 14,500 lines of server-coupled code in `src/app` are rewritten.
- About 35,700 lines of client components move with mechanical changes.
- About 32,500 lines of specs follow them; 143 spec files mock Next.js or actions and are rewritten.
- The first page load is rendered on the client.

**Not chosen**
- **TanStack Start:** a server runtime for server rendering the dashboard does not need.
- **A new contract library:** `apiRoute` already does the work; openapi-typescript and ts-rest are frozen or
  archived, and oRPC 2 is in beta.
- **Workspace packages:** they would move 67,000 lines and rewrite the imports and mocks of 131,000 lines of tests,
  for layers that Fallow already enforces.
- **pg-boss, watch leases and gateway ownership now:** see [ADR 0030](0030-multiple-instances.md).
- **Bun as runtime or package manager**, **Prisma 8**, **Drizzle**.

## Sources

- TanStack Start 1.0: https://tanstack.com/blog/tanstack-start-1-0
- Next.js 16.4: https://nextjs.org/blog/next-16-4
- Next.js Server Actions guide: https://nextjs.org/docs/app/guides/server-actions
- Next.js custom server guide: https://nextjs.org/docs/app/guides/custom-server
- Railway leaving Next.js: https://blog.railway.com/p/moving-railways-frontend-off-nextjs
- Lovable leaving Next.js: https://lovable.dev/blog/how-we-migrated-lovable-dev-away-from-nextjs
- Fastify releases: https://github.com/fastify/fastify/releases
- openapi-typescript maintenance notice: https://github.com/openapi-ts/openapi-typescript/issues/2874
- ts-rest (archived): https://github.com/ts-rest/ts-rest
- Prisma 8 for Prisma 7 users: https://www.prisma.io/docs/orm/coming-from-prisma-orm-7
- Prisma on Bun: https://www.prisma.io/docs/guides/v7/runtimes/bun
- Better Auth with Fastify: https://better-auth.com/docs/integrations/fastify
