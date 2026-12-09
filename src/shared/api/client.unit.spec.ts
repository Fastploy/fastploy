import * as z from "zod";
import { ApiResponseMismatch, createApiClient } from "./client";
import { defineContract } from "./contract";
import { ApiProblem } from "./problem";

const getApp = defineContract({
    surface: "v1",
    method: "GET",
    path: "/apps/:appId/deploy/:deploymentId",
    summary: "Get a Deployment",
    params: z.object({ appId: z.string(), deploymentId: z.string() }),
    query: z.object({
        tailLines: z.coerce.number().optional(),
        preview: z.enum(["true", "false"]).optional(),
        since: z.date().optional(),
        names: z.array(z.string()).optional(),
    }),
    response: z.object({
        id: z.string(),
        createdAt: z.date(),
        finishedAt: z.date().nullable(),
        steps: z.array(z.object({ at: z.date() })),
    }),
    access: { kind: "resource", resource: "deployment", param: "deploymentId", level: "read" },
});

const saveName = defineContract({
    surface: "app",
    method: "POST",
    path: "/settings/name",
    summary: "Save the Organization name",
    body: z.object({ name: z.string() }),
    response: z.object({ name: z.string() }),
    access: { kind: "organization", role: "admin" },
});

const restart = defineContract({
    surface: "v1",
    method: "POST",
    path: "/apps/:appId/restart",
    summary: "Restart an App",
    params: z.object({ appId: z.string() }),
    response: z.undefined(),
    access: { kind: "resource", resource: "app", param: "appId", level: "deploy" },
});

const deleteApp = defineContract({
    surface: "v1",
    method: "DELETE",
    path: "/apps/:appId",
    summary: "Delete an App",
    params: z.object({ appId: z.string() }),
    response: z.undefined(),
    access: { kind: "resource", resource: "app", param: "appId", level: "write" },
});

const deployment = {
    id: "dep-1",
    createdAt: "2026-11-24T08:00:00.000Z",
    finishedAt: null,
    steps: [{ at: "2026-11-24T08:01:00.000Z" }],
};

type Sent = { url: string; init: RequestInit };

function recordingFetch(answer: () => Response | Promise<Response> = () => Response.json(deployment)) {
    const sent: Sent[] = [];
    const fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
        sent.push({ url: String(url), init });
        return answer();
    });
    return { fetch: fetch as unknown as typeof globalThis.fetch, sent };
}

/** A fetch that answers only by failing when its signal aborts, as `fetch` does. */
function hangingFetch() {
    return (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) reject(signal.reason);
            signal?.addEventListener("abort", () => reject(signal.reason));
        });
}

const problem = (status: number, body: object) =>
    Response.json(body, { status, headers: { "content-type": "application/problem+json" } });

describe("createApiClient", () => {
    it("builds the URL from the origin, the surface's prefix and the path, encoding each parameter", async () => {
        const { fetch, sent } = recordingFetch();
        const client = createApiClient({ origin: "https://fastploy.test/", fetch });

        await client.call(getApp, { params: { appId: "app/1", deploymentId: "dep 1" } });

        expect(sent[0]?.url).toBe("https://fastploy.test/api/v1/apps/app%2F1/deploy/dep%201");
        expect(sent[0]?.init.method).toBe("GET");
        expect(sent[0]?.init.body).toBeUndefined();
    });

    it("calls the same origin with a relative URL, sending the session cookie", async () => {
        const { fetch, sent } = recordingFetch(() => Response.json({ name: "Acme" }));
        const client = createApiClient({ origin: "", fetch });

        await client.call(saveName, { body: { name: "Acme" } });

        expect(sent[0]?.url).toBe("/api/app/settings/name");
        expect(sent[0]?.init.credentials).toBe("same-origin");
    });

    it("serialises query values as scalar strings, repeating array values and leaving out undefined ones", async () => {
        const { fetch, sent } = recordingFetch();
        const client = createApiClient({ origin: "https://fastploy.test", fetch });

        await client.call(getApp, {
            params: { appId: "a", deploymentId: "d" },
            query: {
                tailLines: 50,
                preview: "true",
                since: new Date("2026-11-24T08:00:00Z"),
                names: ["web", "worker"],
            },
        });
        await client.call(getApp, { params: { appId: "a", deploymentId: "d" }, query: { tailLines: undefined } });

        expect(sent[0]?.url).toBe(
            "https://fastploy.test/api/v1/apps/a/deploy/d?tailLines=50&preview=true&since=2026-11-24T08%3A00%3A00.000Z&names=web&names=worker",
        );
        expect(sent[1]?.url).toBe("https://fastploy.test/api/v1/apps/a/deploy/d");
    });

    it("sends the body as JSON, and an empty JSON object for a POST without one", async () => {
        const answers = [Response.json({ name: "Acme" }), new Response(null, { status: 204 })];
        const { fetch, sent } = recordingFetch(() => answers.shift() ?? new Response(null));
        const client = createApiClient({ origin: "", fetch });

        await client.call(saveName, { body: { name: "Acme" } });
        await client.call(restart, { params: { appId: "a" } });

        expect(sent[0]?.init.body).toBe('{"name":"Acme"}');
        expect(new Headers(sent[0]?.init.headers).get("content-type")).toBe("application/json");
        expect(sent[1]?.init.body).toBe("{}");
        expect(new Headers(sent[1]?.init.headers).get("content-type")).toBe("application/json");
    });

    it("adds the headers the caller gives, read for every request", async () => {
        const { fetch, sent } = recordingFetch();
        let key = "first";
        const client = createApiClient({
            origin: "https://fastploy.test",
            fetch,
            headers: async () => ({ authorization: `Bearer ${key}`, "fastploy-cli-version": "1.2.3" }),
        });

        await client.call(getApp, { params: { appId: "a", deploymentId: "d" } });
        key = "second";
        await client.call(getApp, { params: { appId: "a", deploymentId: "d" } });

        const headers = sent.map(({ init }) => new Headers(init.headers));
        expect(headers.map((header) => header.get("authorization"))).toEqual(["Bearer first", "Bearer second"]);
        expect(headers[0]?.get("fastploy-cli-version")).toBe("1.2.3");
        expect(headers[0]?.get("accept")).toBe("application/json, application/problem+json");
        expect(headers[0]?.has("content-type")).toBe(false);
    });

    it("revives the response's dates through the shared date mapping", async () => {
        const { fetch } = recordingFetch();
        const client = createApiClient({ origin: "https://fastploy.test", fetch });

        const result = await client.call(getApp, { params: { appId: "a", deploymentId: "d" } });

        expect(result).toEqual({
            id: "dep-1",
            createdAt: new Date("2026-11-24T08:00:00.000Z"),
            finishedAt: null,
            steps: [{ at: new Date("2026-11-24T08:01:00.000Z") }],
        });
        expect(result.createdAt).toBeInstanceOf(Date);
    });

    it.each([
        ["204 without a body", () => new Response(null, { status: 204 })],
        ["200 with an empty body", () => new Response("")],
    ])("answers undefined for %s", async (_name, answer) => {
        const { fetch } = recordingFetch(answer);
        const client = createApiClient({ origin: "https://fastploy.test", fetch });

        await expect(client.call(deleteApp, { params: { appId: "a" } })).resolves.toBeUndefined();
    });

    it("throws an ApiProblem with the problem's members for an error answer", async () => {
        const { fetch } = recordingFetch(() =>
            problem(426, {
                type: "about:blank",
                title: "Upgrade Required",
                status: 426,
                detail: "This Fastploy CLI is too old.",
                code: "cli_outdated",
                minimum: "0.5.0",
            }),
        );
        const client = createApiClient({ origin: "https://fastploy.test", fetch });

        const error = await client.call(getApp, { params: { appId: "a", deploymentId: "d" } }).catch((e) => e);

        expect(error).toBeInstanceOf(ApiProblem);
        expect(error).toMatchObject({
            status: 426,
            title: "Upgrade Required",
            detail: "This Fastploy CLI is too old.",
            message: "This Fastploy CLI is too old.",
            members: { code: "cli_outdated", minimum: "0.5.0" },
        });
    });

    it("throws an ApiProblem from the status and the text when the error answer is not problem JSON", async () => {
        const { fetch } = recordingFetch(
            () => new Response("<html>Bad gateway</html>", { status: 502, statusText: "Bad Gateway" }),
        );
        const client = createApiClient({ origin: "https://fastploy.test", fetch });

        const error = await client.call(getApp, { params: { appId: "a", deploymentId: "d" } }).catch((e) => e);

        expect(error).toBeInstanceOf(ApiProblem);
        expect(error).toMatchObject({
            status: 502,
            title: undefined,
            detail: "<html>Bad gateway</html>",
            message: "<html>Bad gateway</html>",
            members: {},
        });
    });

    it("keeps the title and detail empty for an empty error answer, naming the status in its message", async () => {
        const answers = [
            new Response(null, { status: 502, statusText: "Bad Gateway" }),
            new Response("", { status: 400 }),
        ];
        const { fetch } = recordingFetch(() => answers.shift() ?? new Response(null));
        const client = createApiClient({ origin: "https://fastploy.test", fetch });
        const call = () => client.call(deleteApp, { params: { appId: "a" } }).catch((e: ApiProblem) => e);

        expect(await call()).toMatchObject({
            status: 502,
            title: undefined,
            detail: undefined,
            message: "Bad Gateway",
        });
        expect(await call()).toMatchObject({ status: 400, title: undefined, detail: undefined, message: "HTTP 400" });
    });

    it("throws an ApiResponseMismatch naming the route when an answer does not match its contract", async () => {
        const { fetch } = recordingFetch(() => Response.json({ id: 1 }));
        const client = createApiClient({ origin: "https://fastploy.test", fetch });

        const error = await client.call(getApp, { params: { appId: "a", deploymentId: "d" } }).catch((e) => e);

        expect(error).toBeInstanceOf(ApiResponseMismatch);
        expect(error).toMatchObject({
            name: "ApiResponseMismatch",
            route: "GET /apps/:appId/deploy/:deploymentId",
            message: "GET /apps/:appId/deploy/:deploymentId answered with a body its contract does not accept.",
        });
    });

    it("throws an ApiResponseMismatch naming the route for a 2xx answer that is not JSON", async () => {
        const { fetch } = recordingFetch(() => new Response("<html>Sign in</html>", { status: 200 }));
        const client = createApiClient({ origin: "https://fastploy.test", fetch, responses: "lenient" });

        const error = await client.call(getApp, { params: { appId: "a", deploymentId: "d" } }).catch((e) => e);

        expect(error).toBeInstanceOf(ApiResponseMismatch);
        expect(error.message).toBe("GET /apps/:appId/deploy/:deploymentId answered with a body that is not JSON.");
        expect(error.cause).toBeInstanceOf(SyntaxError);
    });

    it("leniently takes values a newer server added, still reviving dates, and keeps strict parsing by default", async () => {
        const newer = { ...deployment, status: "QUEUED", steps: [{ at: "2026-11-24T08:01:00.000Z", kind: "new" }] };
        const withStatus = defineContract({
            ...getApp,
            response: getApp.response.extend({ status: z.enum(["DONE"]) }),
        });
        const { fetch } = recordingFetch(() => Response.json(newer));
        const lenient = createApiClient({ origin: "https://fastploy.test", fetch, responses: "lenient" });
        const strict = createApiClient({ origin: "https://fastploy.test", fetch });
        const params = { appId: "a", deploymentId: "d" };

        expect(await lenient.call(withStatus, { params })).toEqual({
            ...newer,
            createdAt: new Date(deployment.createdAt),
            steps: [{ at: new Date("2026-11-24T08:01:00.000Z"), kind: "new" }],
        });
        await expect(strict.call(withStatus, { params })).rejects.toBeInstanceOf(ApiResponseMismatch);
    });

    it.each(["", ".", ".."])(
        "refuses the path parameter %j, which URL normalisation would move to another route",
        async (appId) => {
            const { fetch, sent } = recordingFetch();
            const client = createApiClient({ origin: "https://fastploy.test", fetch });

            await expect(client.call(deleteApp, { params: { appId } })).rejects.toThrow(
                `DELETE /apps/:appId: the path parameter appId cannot be ${JSON.stringify(appId)}.`,
            );
            expect(sent).toEqual([]);
        },
    );

    it("encodes path parameters that only contain dots among other characters", async () => {
        const { fetch, sent } = recordingFetch(() => new Response(null, { status: 204 }));
        const client = createApiClient({ origin: "https://fastploy.test", fetch });

        await client.call(deleteApp, { params: { appId: "..web" } });

        expect(sent[0]?.url).toBe("https://fastploy.test/api/v1/apps/..web");
    });

    it("stops a request when the caller's signal aborts", async () => {
        const fetch = hangingFetch();
        const client = createApiClient({ origin: "https://fastploy.test", fetch });
        const controller = new AbortController();

        const call = client.call(deleteApp, { params: { appId: "a" } }, { signal: controller.signal });
        controller.abort(new Error("left the page"));

        await expect(call).rejects.toThrow("left the page");
    });

    it("stops a request that takes longer than its timeout", async () => {
        const fetch = hangingFetch();
        const client = createApiClient({ origin: "https://fastploy.test", fetch });

        await expect(client.call(deleteApp, { params: { appId: "a" } }, { timeoutMs: 5 })).rejects.toMatchObject({
            name: "TimeoutError",
        });
    });

    it("sends no signal when the caller gives neither one nor a timeout", async () => {
        const { fetch, sent } = recordingFetch(() => new Response(null, { status: 204 }));
        const client = createApiClient({ origin: "https://fastploy.test", fetch });

        await client.call(deleteApp, { params: { appId: "a" } });

        expect(sent[0]?.init.signal).toBeUndefined();
        expect(sent[0]?.init.method).toBe("DELETE");
        expect(sent[0]?.init.body).toBeUndefined();
    });
});
