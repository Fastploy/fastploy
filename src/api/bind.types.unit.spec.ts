import * as z from "zod";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { defineContract } from "@/shared/api/contract";
import { bind } from "./bind";

const getApp = defineContract({
    surface: "v1",
    method: "GET",
    path: "/apps/:appId",
    summary: "Get app",
    params: z.object({ appId: z.string() }),
    query: z.object({ lines: z.coerce.number().default(200) }),
    response: z.object({ id: z.string(), createdAt: z.date(), tags: z.array(z.string()).default([]) }),
    access: { kind: "resource", resource: "app", param: "appId", level: "read" },
});

const saveApp = defineContract({
    surface: "v1",
    method: "POST",
    path: "/apps",
    summary: "Save app",
    body: z.object({ name: z.string().min(1) }),
    response: z.undefined(),
    access: { kind: "signedIn" },
});

const identity = { type: "apiKey", session: { organizationId: "org-1" } } as RequesterIdentity;
const request = new Request("http://localhost/api/v1/apps/app-1");
const pipelineParts = {
    resolved: {},
    setCookie: () => undefined,
    operatorTransaction: async () => {
        throw new Error("not an operator route");
    },
};

describe("bind", () => {
    it("gives the handler the contract's parsed params, query and body, and keeps the contract", async () => {
        const route = bind(getApp, async ({ params, query, body }) => {
            expectTypeOf(params).toEqualTypeOf<{ appId: string }>();
            expectTypeOf(query).toEqualTypeOf<{ lines: number }>();
            expectTypeOf(body).toEqualTypeOf<undefined>();
            return { id: params.appId, createdAt: new Date(0) };
        });

        expect(route.contract).toBe(getApp);
        await expect(
            route.handle({
                identity,
                params: { appId: "app-1" },
                query: { lines: 200 },
                body: undefined,
                request,
                ...pipelineParts,
            }),
        ).resolves.toEqual({ id: "app-1", createdAt: new Date(0) });
    });

    it("types a body and the request for the handler", async () => {
        const route = bind(saveApp, async ({ body, params, request: received }) => {
            expectTypeOf(body).toEqualTypeOf<{ name: string }>();
            expectTypeOf(params).toEqualTypeOf<Record<never, never>>();
            expect(received).toBe(request);
            return undefined;
        });
        await expect(
            route.handle({ identity, params: {}, query: {}, body: { name: "web" }, request, ...pipelineParts }),
        ).resolves.toBe(undefined);
    });

    it("types what the resolver loaded, and no identity for a public contract", () => {
        bind(getApp, async ({ resolved, identity: requester }) => {
            expectTypeOf(resolved.app.projectId).toEqualTypeOf<string>();
            expectTypeOf(requester).toEqualTypeOf<RequesterIdentity>();
            return { id: resolved.app.id, createdAt: new Date(0) };
        });
        const status = defineContract({
            surface: "app",
            method: "GET",
            path: "/status",
            summary: "Status",
            response: z.object({}),
            access: { kind: "public" },
            rateLimit: { key: "ip", max: 60, windowSeconds: 60 },
        });
        bind(status, async ({ identity: nobody, resolved }) => {
            expectTypeOf(nobody).toEqualTypeOf<null>();
            expectTypeOf(resolved).toEqualTypeOf<Record<never, never>>();
            return {};
        });
    });

    it("refuses a handler whose answer the contract's response does not accept", () => {
        const route = bind(
            getApp,
            // @ts-expect-error id must be a string, and createdAt is required.
            async ({ params }) => ({ id: params.appId.length }),
        );
        expect(route.contract.path).toBe("/apps/:appId");
    });

    it("refuses a handler that reads a part its contract does not declare", () => {
        const route = bind(saveApp, async ({ params }) => {
            // @ts-expect-error POST /apps has no path parameters.
            expect(params.appId).toBeUndefined();
            return undefined;
        });
        expect(route.contract.method).toBe("POST");
    });

    it("refuses a contract defineContract did not check", () => {
        const plain = {
            surface: "v1",
            method: "GET",
            path: "/apps/:id",
            summary: "Get app",
            params: z.object({ appId: z.string() }),
            response: z.undefined(),
            access: { kind: "signedIn" },
        } as const;
        // @ts-expect-error A plain object skips defineContract's path and access checks.
        const route = bind(plain, async () => undefined);
        expect(route.contract).toBe(plain);
    });

    it("refuses a mismatch between the path and params before any handler is bound", () => {
        expect(() =>
            // @ts-expect-error The path names :id, and params names appId.
            defineContract({
                surface: "v1",
                method: "GET",
                path: "/apps/:id",
                summary: "Get app",
                params: z.object({ appId: z.string() }),
                response: z.object({ id: z.string() }),
                access: { kind: "signedIn" },
            }),
        ).toThrow(TypeError);
    });
});
