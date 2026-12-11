---
name: api-routes
description: Creates and updates Fastploy API routes, /api/v1 (the public REST API) and /api/app (the dashboard's), as contracts in src/shared/contracts with handlers bound in src/api. Use when adding or editing files under src/api or src/shared/contracts, defining route params/query/body/response schemas and access, or handling REST API authorization, errors, and the OpenAPI document.
---

# API Routes

Before finishing, meet docs/code-quality.md (every function passes fallow health with real coverage; no suppressions).

## Quick Start

A route is two halves ([ADR 0028](../../../docs/adr/0028-api-server-and-spa.md)):

- **The contract** in `src/shared/contracts/v1/<resource>.ts`: method, path, summary, Zod schemas and `access`, built with `defineContract` from `@/shared/api/contract`. The dashboard and the CLI may import it, so it imports nothing outside `src/shared` (Fallow's boundary fails otherwise).
- **The handler** in `src/api/v1/<folder>/<resource>.routes.ts`, bound to its contract with `bind` from `@/api/bind`. It calls services in `src/server` and never imports the dashboard (`src/web`).

From `project.ts` and `project.routes.ts`:

```ts
// src/shared/contracts/v1/project.ts
export const projectContracts = {
    getProject: defineContract({
        surface: "v1",
        method: "GET",
        path: "/projects/:id",
        summary: "Get project",
        params: z.object({ id: z.string() }),
        response: ProjectModel,
        access: { kind: "resource", resource: "project", param: "id", level: "read" },
    }),
};

// src/api/v1/project/project.routes.ts
export const projectRoutes = [
    // The pipeline loaded the Project in the requester's Organization (404 otherwise) and authorized `access`.
    bind(projectContracts.getProject, async ({ resolved: { project } }) => project),
];
```

## Two Prefixes

| Prefix | Who calls it | Contracts and handlers | Promise |
| --- | --- | --- | --- |
| `/api/v1` | the CLI, CI and customers, with a REST API key | `src/shared/contracts/v1`, `src/api/v1` | public: in the OpenAPI document, and `oasdiff breaking` fails a breaking change |
| `/api/app` | the dashboard, with its session cookie | `src/shared/contracts/app/<area>.ts`, `src/api/app/<area>.routes.ts` | none: no OpenAPI document, changes with the dashboard; refuses API keys (401) |

A contract's `surface` names its prefix, and `createPipeline` in `src/api/pipeline.ts` refuses at load a route of the other surface. Both prefixes run that one pipeline: match (404), the `public` rate limit (429), identify (401), the identity's rate limit (429) and the same-origin rules (below), the body size (413), parse (415 for a body that is not `application/json`, 422 for invalid input), resolve (404), authorize (403 or 404), run, check the answer against `response` (500) and respond. Every answer, problems included, carries `cache-control: no-store`; a path segment that is not valid percent-encoding answers 404, and a repeated query key is an array where the schema takes one and its last value otherwise. `handleApiV1Request` (`src/api/v1/api-index.ts`) and `handleAppApiRequest` (`src/api/app/index.ts`) are its two configurations, mounted under `/api/v1` and `/api/app` by `hostRoutes` in `src/api/host/routes.ts`. Only v1 serves the OpenAPI document and refuses CLIs older than `MINIMUM_CLI_VERSION` (426).

A dashboard-specific shape is an `/api/app` contract; a v1 contract never changes for the dashboard's sake. An area is a file `src/shared/contracts/app/<area>.ts` exporting one `<area>Contracts` object and a file `src/api/app/<area>.routes.ts` exporting its `<area>Routes`; edit no shared list. `tools/api-areas.mjs` collects them, by area name, into `appContracts` and `appRoutes` in the `areas.generated.ts` files Git ignores; Vitest's config, `yarn typecheck`, `yarn build`, `yarn dev:watch` and CI run it, and you run `node tools/api-areas.mjs` after adding an area while an editor or dev server is open.

Add a new contract object to `v1Contracts` in `src/shared/contracts/v1/index.ts` and its routes to `v1Routes` in `src/api/v1/api-index.ts`, at the same position: the registry's order is the OpenAPI document's and the order routes match in. `src/api/registry.unit.spec.ts` fails, for each surface, when a contract has no handler, a handler has no contract, two routes share a method and path, or a contract names the other surface.

## Same Origin, Sessions and Limits

- **Same origin** (`src/api/same-origin.ts`) applies to every request carrying the session cookie; an `Authorization: Bearer` request is exempt and never reads cookies. A `POST` must be `application/json` (415). A `POST` or `DELETE` must carry `Origin` equal to `PUBLIC_URL`'s origin, never missing or `null`, and `Sec-Fetch-Site` absent or `same-origin` (403). A `GET` takes `Sec-Fetch-Site` absent, `same-origin` or `none` (a typed URL), and refuses `same-site` and `cross-site` (403).
- **A `GET` never changes state.** `src/api/registry.unit.spec.ts` fails when a `GET` contract declares `activity`, `destructive`, `stepUp` or `invalidates`. Mark a change that deletes or stops something `destructive: true`.
- **The cookie cache.** Better Auth's signed session cookie (5 minutes) is read only by a `GET`, so a revoked session may keep reading that long. A `GET` that answers a secret says `cache: false`, or better is a `POST`. Changes, `platform` contracts, streams and sockets read the database.
- **Rate limits.** A `public` contract must declare `rateLimit: { key: "ip" | "identity" | "ip+param", param?, max, windowSeconds }` (typecheck); its buckets live in PostgreSQL (`rate_limit_bucket`, pruned hourly) so every API instance shares them, and an `ip+param` limit counts a parameter its schema refuses as one value. Every other contract defaults to 120 requests a minute per identity and route, and every identity to 1,200 a minute across all routes, in process memory (`src/api/rate-limit.ts`); a REST API key counts on its own, not as its user. A route the CLI polls while it waits declares `rateLimit: POLLED_RATE_LIMIT`. Only requests the same-origin and body rules admit are counted. Too many answers 429 with `Retry-After`, which the CLI waits out. Client addresses come from `clientAddress()` (only `cf-connecting-ip` in production; an IPv6 address counts by its /64).
- **Body size.** At most `maxBodyBytes` (1 MiB by default) by `Content-Length`, and counted as it is read, which stops at the limit (413); a variables change, a Compose import, a `fastploy.yaml` file or a file mount declares more. `src/shared/contracts/registry.unit.spec.ts` checks the largest variables change fits.

## Required Contract Shape

- `surface: "v1"`, `method` (`GET`, `POST`, or `DELETE`), `path` (`:name` for path params), and a short `summary`.
- `params`, `query`, and `body` as Zod schemas. `params` names exactly the path's `:name` segments; a mismatch fails typecheck, and at load. Invalid input returns 422. Query values arrive as strings, so use `z.coerce` for numbers.
- `response` with the success schema. `z.date()` fields are serialized as ISO strings; a response that fails the schema returns 500. For delete routes, declare `response: z.undefined()` and return `undefined`.
- `access`, required and without a default: `signedIn`, `organization` with a role, `resource` with the `ResourceKind`, the path parameter that names it and a level, `platform`, `backups`, `public`, or `inHandler` with a `reason` when the handler must load and authorize what the request names itself (a resource in the body or query, or a requirement one kind cannot say). The pipeline enforces it (below).
- Schemas a contract uses only for itself live in its contract file; models shared with services stay in `src/shared/model`.

## Handler Rules

- `bind` takes only a contract `defineContract` returned (a branded type), and types the handler from it: `params`, `query` and `body` are the parsed values, `resolved` holds what the contract's resolver loaded (such as `resolved.app`), and the handler must return what `response` accepts (`z.input`). `identity` is present except on `public` contracts; `request` is the Web `Request`. `setCookie(values)` adds `Set-Cookie` values to the answer, for a change Better Auth answers with a new session cookie (`POST /account/password`); Better Auth calls take `request.headers`. Scope every other lookup by `identity.session.organizationId`.
- Never authorize in a handler what `access` says. Before the handler runs, the pipeline identifies the requester (`src/api/identity.ts`: an API key, or the session the contract's `auth` takes; 401 otherwise), resolves the resource `access.param` names (`src/api/resolvers.ts`, one resolver per `ResourceKind`, scoped to the requester's Organization: 404 for a missing or foreign ID, for owners and admins too) and calls `authorize` (`src/api/authorize.ts`, the only place a permission is decided: the person's role and group, and a REST API key's role, Projects and Environments). A person who may not even read the resource gets 404, as for another Organization's, so a refusal never confirms it exists; one who may read it but not do this gets 403, as does a key whose limits refuse it. Environments, Stacks, Stack Deployments and plans need the whole Project (`sessionCanReadWholeProject`), not a group that names only some of its Apps. `platform` contracts read the operator from the database, without the cookie cache or a membership, re-check them on every request, and take no resolver: operators reach every Organization, so their handlers load what the path names unscoped.
- An `inHandler` handler loads what the request names in the requester's Organization (404 when it is not there) before authorizing it with `authorize`, `requireApiAppAccess` (`src/api/v1/app/app-access.ts`, the `app` resolver and rule) or the `ensure*` wrappers of `@/server/utils/shared-authorization.utils`, which also refuse another Organization's App or Project. Filter lists with `keyReaches(identity, { projectId, environmentId })`.
- If a requested resource does not exist, throw `new ApiNotFoundException()` (404); throw `ForbiddenException` (403) for a refusal `authorize` cannot express.
- A new ID-bearing resource gets a `ResourceKind`, a resolver and a rule in `authorize`. `src/api/registry.unit.spec.ts` fails when a path parameter is read by no resolver and the contract is not `inHandler`, and lists the `inHandler` contracts for reviewers. `src/__tests__/integration/api/app/authorization-matrix.integration.spec.ts` runs every contract for every kind of person, and another Organization's owner and admin against every contract with a path parameter (404); add the contract's request to the area's own `matrix/<area>.fixtures.ts`, which the spec finds by name: every function it exports gives fixtures, and its `inHandler` export says how its `inHandler` contracts decide (see `backups.fixtures.ts`).
- Throw `ServiceException` for expected domain errors (400), or `ConflictException` when the request conflicts with current state (409); both come from `@/shared/model/service.exception.model`.
- Return success payloads directly; do not wrap them in `{ data }` or build `Response` objects.
- For deployment request routes (`app-deploy.ts`), return `{ deploymentId }`.

## Operator Routes and the Step-Up

- The operator console's routes are `{ kind: "platform", level }` contracts in `src/shared/contracts/app/operator.ts` (reads) and `operator-changes.ts` (changes), handled in `src/api/app/operator*.routes.ts`. Their handlers get `operator`, the operator as a `PlatformSession` with the session's ID, and `operatorTransaction`.
- A change an operator confirms with two-factor sign-in declares `stepUp: (input) => OperatorChange`, the one change (action and target) the grant must be for. The handler gets `confirmation` and hands it to its service, which spends it in its own transaction once the change's checks pass, just before the first write; a refused change (422, 403, a service's own refusal) spends nothing, and the same change may be tried again without a new code.
- `POST /api/app/operator/step-up` issues the grant after the authenticator code and sets it as an `HttpOnly`, `SameSite=Strict` cookie with `Path=/api/app/operator` for two minutes; `GET /operator/step-up/active?action=&target=` says whether one is still held. Spending it clears the cookie. A handler adds any other `Set-Cookie` with `setCookie(value)`.

## Lists: Cursor Paging and Typed Filters

- A list that grows without bound pages (Deployments, Builds, backup and restore runs, Security activity, Operations, the operator's Organizations, Users, Computes and audit log, Alerts): `query: pageQuery({ ...filters })` and `response: page(item)` from `src/shared/api/paging.ts`. `pageQuery` adds `cursor` (opaque base64url JSON of the last row's `createdAt` and `id`, plus `kind` for a list that merges kinds; a forged one answers 422) and `limit` (1 to 100, default 50).
- The handler reads with `pageRead(query.cursor, query.limit)` and answers `takePage(rows, query.limit)` (`src/server/utils/cursor-page.utils.ts`): newest first, ties broken by ID, so no row is skipped or repeated. Operations (`operations-page.utils.ts`) merges five kinds on the same helpers.
- Filters are typed query parameters: `z.enum` for a status, `z.coerce` for numbers and dates, `q` for search. Nothing is filtered on the client. A list bounded by its parent (an App's ports, variables, domains) returns an array.
- The dashboard keeps a list's filters in the address with `useListSearch(schema)` (`src/web/lib/api/list-search.ts`).

## Errors: problem+json

- Every error answer is `application/problem+json` from `src/api/problem.ts` (`problem`, `mapError`): `type`, `title`, `status`, `detail`, and where they apply `code` (`validation`, `conflict`, `rate_limited`, `compute_offline`, `step_up_required`), `errors` (field messages by field), `fix` (one sentence where Fastploy knows the fix) and `requestId`. The shared schema is `problemResponseSchema` (`src/shared/api/problem.ts`); new members are additions `oasdiff` accepts.
- `FormValidationException` answers 422 with `errors`; a contract's own validation answers 422 with the body's invalid fields in `errors`; `ConflictException` 409 `conflict`; `TooManyRequestsException` 429 `rate_limited` with `Retry-After`; an offline Compute 503 `compute_offline` with its `fix`.
- The pipeline gives every request an ID: each problem carries it as `requestId`, and an unexpected error is logged with it (`[API] request <id> failed:`), never sent.
- The dashboard turns an `ApiProblem` into one presentation with `presentProblem` (`src/web/lib/api/problem-ui.ts`) and shows it with `ErrorBlock` (`src/web/components/custom/error-block.tsx`); `showFieldErrors` puts a 422's `errors` on a react-hook-form.

## Activity

A change that deletes or stops something (`destructive: true`) and every Team change declares `activity` (`src/api/registry.unit.spec.ts` fails otherwise): `{ action: "<object>.<verb>", target: (input, output) => ({ type, id }), summary: (input, output) => string }`. The pipeline writes an `ActivityEvent` (`src/api/activity.ts`) after the handler succeeded, and for a `destructive` change also after it failed; it adds the Project, Environment and App the resolver found, and the actor (the person, or the REST API key). Build the summary from the request's own fields, never a secret or a 2FA code. Recording never fails the request; the worker deletes events after 90 days.

## Streams, Downloads, Callbacks and Webhooks

Routes that keep URLs of their own live in `src/api/raw` and are listed with their methods in the host's route table, `hostRoutes` in `src/api/host/routes.ts`, which Fastify serves; a new path needs a line there. A Server-Sent Events stream or a download is a contract on the `raw` surface (`src/shared/contracts/raw`, whole paths such as `/api/build-logs`) with `kind: "stream"` or `kind: "raw"` and `response: rawResponse`; its handler returns the `Response` it built, and `handleRawRequest` runs the whole pipeline (identity, limits, same-origin rules, resolve, authorize), always reading the session from the database. An open stream re-checks its viewer every 30 seconds with `recheckStreamAccess`; an open terminal every 5 seconds, and at once when its Organization changed, with `recheckTerminalAccess`. Provider callbacks, webhooks, the device login, `/.well-known/*` and `/api/health` speak their own protocols and authenticate themselves (signatures, credentials, capability URLs), so they are plain Web handlers (`(request: Request) => Promise<Response>`) in `src/api/raw/<name>.ts`, with their status codes and bodies unchanged.

## What a Change Invalidates

A `POST` or `DELETE` contract lists the queries it makes stale: `invalidates: (input, output) => [keys.prefix(appContracts.getApp, { appId: input.params?.appId })]`, with the key builders of `src/shared/api/keys.ts`. `useApiMutation` invalidates them on success; it replaces cache tags for the dashboard. A `GET` never declares it (registry test).

## Write Route Pattern

Use POST upsert semantics: when `body.id` is set, load the existing record in the organization (404 if missing) and update it; otherwise create. See `saveApp` in `src/shared/contracts/v1/app.ts`.

## The Typed Client

`createApiClient` in `src/shared/api/client.ts` calls a route from its contract, with no code generation: `client.call(contract, { params, query, body }, { signal, timeoutMs })`. The input is exactly the parts the contract declares, the URL is the surface's prefix (`surfacePrefix` in `contract.ts`) plus the path with each parameter encoded, and the answer is parsed through the response schema with dates revived by the shared date mapping (`dates.ts`). An answer outside 2xx throws `ApiProblem` (`problem.ts`) with `status`, `title`, `detail` and any other members, such as `code`. A 2xx answer that is not JSON, or that the contract refuses, throws `ApiResponseMismatch` naming the route; `responses: "lenient"`, for clients released apart from the server such as the CLI, instead keeps such an answer's values (a status a newer server added) and only revives its dates. Path parameters `""`, `.` and `..` are refused, since URL normalisation would send them to another route. In the browser, `origin: ""` calls the same origin with the session cookie; the CLI passes its origin and an `authorization` header. A query holds only scalars and arrays of scalars (`src/shared/contracts/registry.unit.spec.ts`), since the client sends each as a string.

## The OpenAPI Document

`src/api/v1/openapi.yaml` is built from `v1Contracts` and committed. `api-index.unit.spec.ts` fails when the contracts produce another document; after a deliberate change, `yarn openapi:update` rewrites it, and `oasdiff breaking` (`tools/pinned-tools.mjs`, run by PR CI) reports a breaking change against the base branch, without blocking.

## Validation Checklist

- Cover handlers in `api-index.unit.spec.ts` or a `<resource>.routes.unit.spec.ts` beside the route, and end-to-end in an integration spec under `src/__tests__/integration/server/api/v1/` (such as `variables-api.integration.spec.ts`).
- Assert what must not typecheck in a `*.types.unit.spec.ts` with `// @ts-expect-error <why>`, the one place Oxlint allows it (see `bind.types.unit.spec.ts`).
- Run `yarn typecheck` (it includes `tsconfig.api.json`, which checks `src/api`, `src/shared/api` and `src/shared/contracts` with `noUncheckedIndexedAccess`) and `yarn test src/api src/shared/contracts`.
- Check `CONTEXT.md` for REST API domain terms and write semantics (POST Upsert, Full Schema Write) before changing behavior.
