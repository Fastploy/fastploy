import * as z from "zod";
import { type ApiClient, createApiClient } from "./client";
import { defineContract } from "./contract";

// Type assertions: each `@ts-expect-error` line must fail typecheck, or the typecheck fails on the unused directive.

const getApp = defineContract({
    surface: "v1",
    method: "GET",
    path: "/apps/:appId",
    summary: "Get app",
    params: z.object({ appId: z.string() }),
    query: z.object({ lines: z.coerce.number().optional() }),
    response: z.object({ id: z.string(), createdAt: z.date() }),
    access: { kind: "resource", resource: "app", param: "appId", level: "read" },
});

const listApps = defineContract({
    surface: "v1",
    method: "GET",
    path: "/apps",
    summary: "List apps",
    query: z.object({ projectId: z.string().optional() }),
    response: z.array(z.object({ id: z.string() })),
    access: { kind: "signedIn" },
});

const saveApp = defineContract({
    surface: "v1",
    method: "POST",
    path: "/apps",
    summary: "Save app",
    body: z.object({ name: z.string(), replicas: z.number().default(1) }),
    response: z.object({ id: z.string() }),
    access: { kind: "inHandler", reason: "The Project is in the body." },
});

const client: ApiClient = createApiClient({ origin: "", fetch: async () => Response.json({}) });

describe("the client's types", () => {
    it("returns the response's output type, with dates as Date", () => {
        const call = () => client.call(getApp, { params: { appId: "a" } });
        expectTypeOf(call).returns.resolves.toEqualTypeOf<{
            id: string;
            createdAt: Date;
        }>();
    });

    it("requires the parts a contract declares, and takes no other", async () => {
        // @ts-expect-error getApp declares params, so the input must carry them.
        await client.call(getApp, {}).catch(() => undefined);
        // @ts-expect-error appId is a string.
        await client.call(getApp, { params: { appId: 1 } }).catch(() => undefined);
        // @ts-expect-error getApp declares no body.
        await client.call(getApp, { params: { appId: "a" }, body: {} }).catch(() => undefined);
        // @ts-expect-error saveApp's body needs its name.
        await client.call(saveApp, { body: {} }).catch(() => undefined);
        // @ts-expect-error saveApp declares a body, so the input cannot be left out.
        await client.call(saveApp).catch(() => undefined);
    });

    it("takes the input type of the body, so fields with defaults may be left out", async () => {
        await client.call(saveApp, { body: { name: "web" } }).catch(() => undefined);
    });

    it("lets the input be left out when every declared part is optional", async () => {
        await client.call(listApps).catch(() => undefined);
        await client.call(listApps, { query: { projectId: "p" } }).catch(() => undefined);
        // @ts-expect-error projectId is a string.
        await client.call(listApps, { query: { projectId: 1 } }).catch(() => undefined);
    });
});
