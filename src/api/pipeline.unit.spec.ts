const mocks = vi.hoisted(() => ({ resolve: vi.fn(), authorize: vi.fn(), bucket: vi.fn(), record: vi.fn() }));
vi.mock("@/server/utils/rate-limit-bucket.utils", async (importOriginal) => ({
    ...(await importOriginal()),
    takeSharedBucket: mocks.bucket,
}));
vi.mock("./resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("./authorize", () => ({ authorize: mocks.authorize, requireOperator: vi.fn() }));
vi.mock("./activity", () => ({ recordActivity: mocks.record }));

import * as z from "zod";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { type ActivitySpec, type Contract, defineContract, rawResponse, surfacePrefix } from "@/shared/api/contract";
import { ApiNotFoundException, ForbiddenException } from "@/shared/model/service.exception.model";
import { bind } from "./bind";
import type { Identification } from "./identity";
import { createPipeline } from "./pipeline";
import { resetLocalBuckets } from "./rate-limit";

/** The same-origin rules for sessions have their own specs. */
const identity = { type: "apiKey", session: { organizationId: "org-1", userId: "user-1" } } as RequesterIdentity;
const PUBLIC_ORIGIN = "https://app.fastploy.test";
const signedIn: Identification = { identity, setCookie: [] };

function routesOn<S extends "app" | "v1">(surface: S) {
    const getDeployment = defineContract({
        surface,
        method: "GET",
        path: "/apps/:appId/deployments/:deploymentId",
        summary: "Get a Deployment",
        params: z.object({ appId: z.string(), deploymentId: z.uuid() }),
        query: z.object({ lines: z.coerce.number().int().optional(), names: z.array(z.string()).optional() }),
        response: z.object({ id: z.string(), createdAt: z.date(), finishedAt: z.date().nullable() }),
        access: { kind: "resource", resource: "deployment", param: "deploymentId", level: "read" },
    });
    const rename = defineContract({
        surface,
        method: "POST",
        path: "/apps/:appId/name",
        summary: "Rename an App",
        params: z.object({ appId: z.string() }),
        body: z.object({ name: z.string().min(1) }),
        response: z.object({ name: z.string() }),
        access: { kind: "resource", resource: "app", param: "appId", level: "write" },
    });
    const remove = defineContract({
        surface,
        method: "DELETE",
        path: "/apps/:appId",
        summary: "Delete an App",
        params: z.object({ appId: z.string() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "app", param: "appId", level: "write" },
    });
    const handlers = {
        get: vi.fn(
            async (_context: unknown): Promise<unknown> => ({
                id: "dep-1",
                createdAt: new Date("2026-11-24T08:00:00.000Z"),
                finishedAt: null,
            }),
        ),
        rename: vi.fn(async (_context: unknown): Promise<unknown> => ({ name: "web" })),
        remove: vi.fn(async (_context: unknown) => undefined),
    };
    return {
        handlers,
        routes: [
            bind(getDeployment, async (context) => handlers.get(context) as never),
            bind(rename, async (context) => handlers.rename(context) as never),
            bind(remove, async (context) => handlers.remove(context)),
        ],
    };
}

const deploymentId = "7d0c2f8e-4b1a-4c3e-9f6d-2a5b8c1e0f3a";

describe.each(["app", "v1"] as const)("the request pipeline on /api/%s", (surface) => {
    const prefix = `http://localhost${surfacePrefix[surface]}`;
    const identify = vi.fn(async (_request: Request, _contract: Contract): Promise<Identification> => signedIn);
    let setup: ReturnType<typeof routesOn>;
    let handle: (request: Request) => Promise<Response>;

    beforeEach(() => {
        identify.mockClear().mockResolvedValue(signedIn);
        mocks.resolve.mockReset().mockResolvedValue({ rows: { app: { id: "app-1" } }, subject: { appId: "app-1" } });
        mocks.authorize.mockReset().mockResolvedValue(undefined);
        mocks.bucket.mockReset().mockResolvedValue({ count: 1, resetAt: new Date(Date.now() + 60_000) });
        resetLocalBuckets();
        vi.stubEnv("PUBLIC_URL", PUBLIC_ORIGIN);
        setup = routesOn(surface);
        handle = createPipeline({ surface, routes: setup.routes, identify });
    });

    const json = (path: string, body: unknown, contentType = "application/json") =>
        handle(
            new Request(`${prefix}${path}`, {
                method: "POST",
                headers: { "content-type": contentType },
                body: typeof body === "string" ? body : JSON.stringify(body),
            }),
        );

    it("answers a route it does not know with a 404 problem, before reading the identity", async () => {
        for (const request of [
            new Request(`${prefix}/unknown`),
            new Request(`${prefix}/apps/app-1/name`),
            new Request(`${prefix}/apps/app-1`, { method: "POST" }),
        ]) {
            const response = await handle(request);
            expect(response.status).toBe(404);
            expect(response.headers.get("content-type")).toBe("application/problem+json");
            expect(await response.json()).toMatchObject({ status: 404, title: "Not Found" });
        }
        expect(identify).not.toHaveBeenCalled();
    });

    it("answers 401 without an identity, and never runs the handler", async () => {
        identify.mockResolvedValue({ identity: null, setCookie: [] });

        const response = await handle(new Request(`${prefix}/apps/app-1/deployments/${deploymentId}`));

        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({ status: 401, title: "Unauthorized" });
        expect(setup.handlers.get).not.toHaveBeenCalled();
    });

    it("answers 415 to a body that is not JSON, and takes JSON with parameters", async () => {
        const refused = await json("/apps/app-1/name", "name=web", "application/x-www-form-urlencoded");
        expect(refused.status).toBe(415);
        expect(await refused.json()).toMatchObject({ status: 415, title: "Unsupported Media Type" });
        expect(setup.handlers.rename).not.toHaveBeenCalled();

        const accepted = await json("/apps/app-1/name", { name: "web" }, "application/json; charset=utf-8");
        expect(accepted.status).toBe(200);
        expect(setup.handlers.rename).toHaveBeenCalledWith(
            expect.objectContaining({ identity, params: { appId: "app-1" }, body: { name: "web" } }),
        );
    });

    it.each([
        ["an invalid path parameter", () => handle(new Request(`${prefix}/apps/app-1/deployments/not-a-uuid`))],
        [
            "an invalid query value",
            () => handle(new Request(`${prefix}/apps/app-1/deployments/${deploymentId}?lines=many`)),
        ],
        ["an invalid body", () => json("/apps/app-1/name", { name: "" })],
        ["a body that is not JSON at all", () => json("/apps/app-1/name", "{")],
    ])("answers 422 to %s", async (_case, send) => {
        const response = await send();

        expect(response.status).toBe(422);
        expect(await response.json()).toMatchObject({
            status: 422,
            title: "Unprocessable Entity",
            detail: expect.stringContaining("Request validation failed."),
        });
        expect(setup.handlers.get).not.toHaveBeenCalled();
        expect(setup.handlers.rename).not.toHaveBeenCalled();
    });

    it("names an invalid body field in the 422's errors, for the form to show under the field", async () => {
        const response = await json("/apps/app-1/name", { name: "" });
        expect(await response.json()).toMatchObject({
            code: "validation",
            errors: { name: [expect.any(String)] },
        });
    });

    it("gives every problem a request ID, and logs an unexpected failure with it", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => log.mockRestore());
        setup.handlers.remove.mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.0.0.5"));
        const failed = await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }));
        const notFound = await handle(new Request(`${prefix}/unknown`));
        const { requestId } = (await failed.json()) as { requestId: string };
        expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
        expect(log).toHaveBeenCalledWith(`[API] request ${requestId} failed:`, expect.any(Error));
        const other = (await notFound.json()) as { requestId: string };
        expect(other.requestId).toMatch(/^[0-9a-f-]{36}$/);
        expect(other.requestId).not.toBe(requestId);
        expect(notFound.headers.get("content-type")).toBe("application/problem+json");
    });

    it("parses the query, collecting a repeated key into an array, and otherwise taking its last value", async () => {
        await handle(new Request(`${prefix}/apps/app-1/deployments/${deploymentId}?lines=20&names=web&names=worker`));
        await handle(new Request(`${prefix}/apps/app-1/deployments/${deploymentId}?names=web&lines=1&lines=30`));

        expect(setup.handlers.get.mock.calls.map(([context]) => (context as { query: unknown }).query)).toEqual([
            { lines: 20, names: ["web", "worker"] },
            { names: ["web"], lines: 30 },
        ]);
    });

    it("answers 404 to a path segment that is not valid percent-encoding, before reading the identity", async () => {
        const response = await handle(new Request(`${prefix}/apps/%E0/deployments/${deploymentId}`));

        expect(response.status).toBe(404);
        expect(response.headers.get("content-type")).toBe("application/problem+json");
        expect(identify).not.toHaveBeenCalled();
    });

    it("lets no answer be cached, successes and problems alike", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        identify.mockResolvedValueOnce({ identity: null, setCookie: [] });
        const unauthorized = await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }));
        setup.handlers.remove.mockRejectedValueOnce(new Error("boom"));
        const failed = await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }));
        const answers = [
            await handle(new Request(`${prefix}/apps/app-1/deployments/${deploymentId}`)),
            await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" })),
            await handle(new Request(`${prefix}/unknown`)),
            await json("/apps/app-1/name", "name=web", "text/plain"),
            await json("/apps/app-1/name", { name: "" }),
            unauthorized,
            failed,
        ];

        expect(answers.map(({ status }) => status)).toEqual([200, 200, 404, 415, 422, 401, 500]);
        expect(answers.map(({ headers }) => headers.get("cache-control"))).toEqual(Array(7).fill("no-store"));
        vi.mocked(console.error).mockRestore();
    });

    it("sends dates as ISO strings", async () => {
        const response = await handle(new Request(`${prefix}/apps/app-1/deployments/${deploymentId}`));

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            id: "dep-1",
            createdAt: "2026-11-24T08:00:00.000Z",
            finishedAt: null,
        });
    });

    it("answers 500 when the handler returns what the contract's response refuses", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        setup.handlers.get.mockResolvedValue({ id: 1 });

        const response = await handle(new Request(`${prefix}/apps/app-1/deployments/${deploymentId}`));

        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({
            status: 500,
            detail: "Something failed on our side. Try again.",
        });
        expect(logged).toHaveBeenCalled();
        logged.mockRestore();
    });

    it("answers an empty 200 for a route that returns nothing", async () => {
        const response = await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }));

        expect(response.status).toBe(200);
        expect(await response.text()).toBe("");
        expect(setup.handlers.remove).toHaveBeenCalledWith(expect.objectContaining({ params: { appId: "app-1" } }));
    });

    it("lets the surface answer first, as v1 does for its documentation and outdated CLIs", async () => {
        const intercepted = createPipeline({
            surface,
            routes: setup.routes,
            identify,
            intercept: async (_request, path) => (path === "/openapi" ? new Response("docs") : undefined),
        });

        expect(await (await intercepted(new Request(`${prefix}/openapi`))).text()).toBe("docs");
        expect((await intercepted(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }))).status).toBe(200);
    });

    it("resolves what the path names and authorizes it, handing the handler the rows", async () => {
        const response = await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }));

        expect(response.status).toBe(200);
        const contract = setup.routes[2]?.contract;
        expect(identify).toHaveBeenCalledWith(expect.any(Request), contract);
        expect(mocks.resolve).toHaveBeenCalledWith(identity, contract, { appId: "app-1" });
        expect(mocks.authorize).toHaveBeenCalledWith(identity, contract?.access, { appId: "app-1" });
        expect(setup.handlers.remove).toHaveBeenCalledWith(
            expect.objectContaining({ resolved: { app: { id: "app-1" } } }),
        );
    });

    it("answers 404 for what another Organization has, before authorizing, and 403 when authorizing refuses", async () => {
        mocks.resolve.mockRejectedValueOnce(new ApiNotFoundException());
        const foreign = await handle(new Request(`${prefix}/apps/app-2`, { method: "DELETE" }));
        expect(foreign.status).toBe(404);
        expect(mocks.authorize).not.toHaveBeenCalled();

        mocks.authorize.mockRejectedValueOnce(new ForbiddenException("You don't have access to this."));
        const refused = await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }));
        expect(refused.status).toBe(403);
        expect(setup.handlers.remove).not.toHaveBeenCalled();
    });

    it("carries the Set-Cookie values reading the session produced, on successes and problems", async () => {
        identify.mockResolvedValue({ identity, setCookie: ["session=fresh; Path=/; HttpOnly"] });
        const ok = await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }));
        mocks.authorize.mockRejectedValueOnce(new ForbiddenException("No."));
        const refused = await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }));

        expect(ok.headers.getSetCookie()).toEqual(["session=fresh; Path=/; HttpOnly"]);
        expect(refused.headers.getSetCookie()).toEqual(["session=fresh; Path=/; HttpOnly"]);
    });

    it("carries Better Auth's cookie-clearing Set-Cookie on a 401", async () => {
        identify.mockResolvedValue({ identity: null, setCookie: ["session_token=; Max-Age=0"] });
        const response = await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }));
        expect(response.status).toBe(401);
        expect(response.headers.getSetCookie()).toEqual(["session_token=; Max-Age=0"]);
    });

    it("holds a session's requests to the same-origin rules, and a key's to none of them", async () => {
        identify.mockResolvedValue({ identity: { ...identity, type: "session" }, setCookie: [] });
        const rename = (headers: Record<string, string>) =>
            handle(
                new Request(`${prefix}/apps/app-1/name`, {
                    method: "POST",
                    headers: { "content-type": "application/json", ...headers },
                    body: JSON.stringify({ name: "web" }),
                }),
            );
        expect((await rename({})).status).toBe(403);
        expect((await rename({ origin: "https://evil.test" })).status).toBe(403);
        expect((await rename({ origin: PUBLIC_ORIGIN, "sec-fetch-site": "same-site" })).status).toBe(403);
        expect((await rename({ origin: PUBLIC_ORIGIN, "sec-fetch-site": "same-origin" })).status).toBe(200);
        expect(setup.handlers.rename).toHaveBeenCalledTimes(1);

        identify.mockResolvedValue({ identity, setCookie: [] });
        expect((await rename({})).status).toBe(200);
    });

    it("stops reading a chunked body once it passes the limit, instead of buffering all of it first", async () => {
        const chunk = new Uint8Array(64 * 1024).fill(32);
        let pulled = 0;
        let cancelled = false;
        // 64 MiB without a Content-Length, produced only as fast as the pipeline reads it.
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulled += 1;
                if (pulled > 1024) controller.close();
                else controller.enqueue(chunk);
            },
            cancel() {
                cancelled = true;
            },
        });
        const response = await handle(
            new Request(`${prefix}/apps/app-1/name`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body,
                duplex: "half",
            } as RequestInit),
        );
        expect(response.status).toBe(413);
        expect(cancelled).toBe(true);
        // 1 MiB is 16 chunks; a few more may be in flight when the read stops.
        expect(pulled).toBeLessThan(24);
        expect(setup.handlers.rename).not.toHaveBeenCalled();
    });

    it("refuses a body longer than the contract allows, even without a Content-Length", async () => {
        const huge = JSON.stringify({ name: "x".repeat(1024 * 1024) });
        const response = await handle(
            new Request(`${prefix}/apps/app-1/name`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: new Blob([huge]).stream(),
                duplex: "half",
            } as RequestInit),
        );
        expect(response.status).toBe(413);
        expect(setup.handlers.rename).not.toHaveBeenCalled();
    });

    it("counts only requests it admits, so another site cannot use up a person's limit by sending refused ones", async () => {
        identify.mockResolvedValue({ identity: { ...identity, type: "session" }, setCookie: [] });
        const read = (site: string) =>
            handle(
                new Request(`${prefix}/apps/app-1/deployments/${deploymentId}`, {
                    headers: { "sec-fetch-site": site },
                }),
            );
        for (let request = 0; request < 150; request += 1) expect((await read("same-site")).status).toBe(403);
        expect((await read("same-origin")).status).toBe(200);
    });

    it("answers 429 once an identity used up a route's requests for the minute", async () => {
        const read = () => handle(new Request(`${prefix}/apps/app-1/deployments/${deploymentId}`));
        for (let request = 0; request < 120; request += 1) expect((await read()).status).toBe(200);
        const limited = await read();
        expect(limited.status).toBe(429);
        expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
        expect(await limited.json()).toMatchObject({ detail: "Too many attempts. Try again in one minute." });
        // Each route counts on its own, so a page loading many reads at once never runs out.
        expect((await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }))).status).toBe(200);
    });

    it("serves a public contract without identifying anyone", async () => {
        const status = defineContract({
            surface,
            method: "GET",
            path: "/status",
            summary: "Status",
            response: z.object({ ok: z.boolean() }),
            access: { kind: "public" },
            rateLimit: { key: "ip", max: 60, windowSeconds: 60 },
        });
        const handler = vi.fn(async () => ({ ok: true }));
        const pipeline = createPipeline({ surface, routes: [bind(status, handler)], identify });

        const response = await pipeline(new Request(`${prefix}/status`, { headers: { "x-real-ip": "203.0.113.7" } }));

        expect(await response.json()).toEqual({ ok: true });
        expect(mocks.bucket).toHaveBeenCalledWith(`GET ${surface}/status:203.0.113.7`, 60);
        mocks.bucket.mockResolvedValueOnce({ count: 61, resetAt: new Date(Date.now() + 30_000) });
        expect((await pipeline(new Request(`${prefix}/status`))).status).toBe(429);
        expect(identify).not.toHaveBeenCalled();
        expect(handler).toHaveBeenCalledWith(expect.objectContaining({ identity: null, resolved: {} }));
        expect(mocks.authorize).toHaveBeenCalledWith(null, { kind: "public" }, {});
    });

    it("gives an operator route a transaction that checks the operator again, and no other route", async () => {
        const handlers = setup.handlers.remove.mock;
        await handle(new Request(`${prefix}/apps/app-1`, { method: "DELETE" }));
        const [context] = handlers.calls[0] as [{ operatorTransaction: (fn: () => Promise<void>) => Promise<void> }];
        expect(() => context.operatorTransaction(async () => undefined)).toThrow(
            "DELETE /apps/:appId is not an operator route.",
        );
    });

    it("refuses a step-up on a route no operator calls", async () => {
        const cookie = defineContract({
            surface,
            method: "POST",
            path: "/cookie",
            summary: "Set a cookie",
            response: z.object({}),
            access: { kind: "signedIn" },
            stepUp: () => ({ action: "setUserBan", target: "user-2" }),
        });
        const handler = vi.fn(async () => ({}));
        const pipeline = createPipeline({ surface, routes: [bind(cookie, handler)], identify });
        const silenced = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const response = await pipeline(new Request(`${prefix}/cookie`, { method: "POST" }));
        silenced.mockRestore();
        // Nobody on it is an operator: a programming error, never run.
        expect(response.status).toBe(500);
        expect(handler).not.toHaveBeenCalled();
    });

    it("refuses at load a route whose contract belongs to the other surface", () => {
        const other = routesOn(surface === "app" ? "v1" : "app");

        expect(() => createPipeline({ surface, routes: other.routes, identify })).toThrow(
            `GET /apps/:appId/deployments/:deploymentId belongs to /api/${surface === "app" ? "v1" : "app"}, not /api/${surface}.`,
        );
    });
});

describe("Activity and the answers of stream and raw routes", () => {
    const identify = vi.fn(async (_request: Request, _contract: Contract): Promise<Identification> => signedIn);
    const activity: ActivitySpec = {
        action: "app.delete",
        target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
        summary: () => "Deleted the App",
    };
    const contractOf = (destructive: boolean) =>
        defineContract({
            surface: "app",
            method: "DELETE",
            path: "/apps/:appId",
            summary: "Delete an App",
            params: z.object({ appId: z.string() }),
            response: z.undefined(),
            access: { kind: "resource", resource: "app", param: "appId", level: "write" },
            ...(destructive ? { destructive: true as const } : {}),
            activity,
        });
    const remove = (handler: () => Promise<undefined>, destructive = true) =>
        createPipeline({ surface: "app", routes: [bind(contractOf(destructive), handler)], identify })(
            new Request("http://localhost/api/app/apps/app-1", { method: "DELETE" }),
        );

    beforeEach(() => {
        mocks.record.mockReset().mockResolvedValue(undefined);
        mocks.resolve.mockReset().mockResolvedValue({ rows: {}, subject: { appId: "app-1", projectId: "p-1" } });
        mocks.authorize.mockReset().mockResolvedValue(undefined);
    });

    it("records a change once it succeeded, with the subject the resolver found", async () => {
        expect((await remove(async () => undefined)).status).toBe(200);
        expect(mocks.record).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                identity,
                input: expect.objectContaining({ params: { appId: "app-1" } }),
                output: undefined,
                outcome: "SUCCESS",
                subject: { appId: "app-1", projectId: "p-1" },
                requestId: expect.any(String),
            }),
        );
    });

    it("records a destructive change that failed, and only a destructive one", async () => {
        const failing = async () => {
            throw new ForbiddenException("No.");
        };
        expect((await remove(failing)).status).toBe(403);
        expect(mocks.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: "FAILURE" }));
        mocks.record.mockClear();
        expect((await remove(failing, false)).status).toBe(403);
        expect(mocks.record).not.toHaveBeenCalled();
    });

    it("sends a stream's own Response, adding no-store and the session's cookies to its headers", async () => {
        const stream = defineContract({
            surface: "raw",
            kind: "stream",
            method: "GET",
            path: "/api/events",
            summary: "Events",
            response: rawResponse,
            access: { kind: "signedIn" },
        });
        identify.mockResolvedValueOnce({ identity, setCookie: ["session=fresh"] });
        const handle = createPipeline({
            surface: "raw",
            routes: [bind(stream, async () => Response.redirect("https://app.fastploy.test/elsewhere", 302))],
            identify,
        });
        const response = await handle(new Request("http://localhost/api/events"));
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("https://app.fastploy.test/elsewhere");
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("set-cookie")).toBe("session=fresh");
    });

    it("refuses at definition a stream that does not answer rawResponse, and a JSON route that does", () => {
        const define = defineContract as (contract: object) => unknown;
        const base = { method: "GET", summary: "x", access: { kind: "signedIn" } };
        expect(() => define({ ...base, surface: "raw", kind: "stream", path: "/a", response: z.object({}) })).toThrow(
            "GET /a: only a stream or raw contract answers rawResponse, and it always does.",
        );
        expect(() => define({ ...base, surface: "app", path: "/b", response: rawResponse })).toThrow(
            "GET /b: only a stream or raw contract answers rawResponse, and it always does.",
        );
    });
});
