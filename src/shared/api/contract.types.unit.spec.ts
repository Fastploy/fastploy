import * as z from "zod";
import { defineContract } from "./contract";

// Type assertions: each `@ts-expect-error` line must fail typecheck, or the typecheck fails on the unused directive.

const app = z.object({ id: z.string(), name: z.string() });

describe("defineContract's types", () => {
    it("keeps the literal method, path, access and schema types", () => {
        const contract = defineContract({
            surface: "v1",
            method: "GET",
            path: "/apps/:appId",
            summary: "Get app",
            params: z.object({ appId: z.string() }),
            response: app,
            access: { kind: "resource", resource: "app", param: "appId", level: "read" },
        });

        expectTypeOf(contract.method).toEqualTypeOf<"GET">();
        expectTypeOf(contract.path).toEqualTypeOf<"/apps/:appId">();
        expectTypeOf(contract.access.kind).toEqualTypeOf<"resource">();
        expectTypeOf<z.output<typeof contract.params>>().toEqualTypeOf<{ appId: string }>();
        expectTypeOf<z.output<typeof contract.response>>().toEqualTypeOf<{ id: string; name: string }>();
    });

    it("refuses params whose keys differ from the path's parameters", () => {
        expect(() =>
            // @ts-expect-error The path names :id, and params names appId.
            defineContract({
                surface: "v1",
                method: "GET",
                path: "/apps/:id",
                summary: "Get app",
                params: z.object({ appId: z.string() }),
                response: app,
                access: { kind: "signedIn" },
            }),
        ).toThrow(TypeError);
    });

    it("refuses a path parameter that params leaves out", () => {
        expect(() =>
            // @ts-expect-error The path names :appId, and the contract has no params.
            defineContract({
                surface: "v1",
                method: "DELETE",
                path: "/apps/:appId",
                summary: "Delete app",
                response: z.undefined(),
                access: { kind: "signedIn" },
            }),
        ).toThrow(TypeError);
    });

    it("refuses access to a resource named by something other than a path parameter", () => {
        expect(() =>
            // @ts-expect-error access names projectId, which the path does not have.
            defineContract({
                surface: "v1",
                method: "GET",
                path: "/apps/:appId",
                summary: "Get app",
                params: z.object({ appId: z.string() }),
                response: app,
                access: { kind: "resource", resource: "app", param: "projectId", level: "read" },
            }),
        ).toThrow(TypeError);
    });

    it("checks the level against the kind of resource", () => {
        const contract = defineContract({
            surface: "v1",
            method: "GET",
            path: "/projects/:id",
            summary: "Get project",
            params: z.object({ id: z.string() }),
            response: z.object({ id: z.string() }),
            // @ts-expect-error A Project's levels are read, createApp, deleteApp and delete.
            access: { kind: "resource", resource: "project", param: "id", level: "deploy" },
        });
        expect(contract.access.kind).toBe("resource");
    });

    it("requires access", () => {
        expect(() =>
            // @ts-expect-error Every contract declares who may call it.
            defineContract({
                surface: "v1",
                method: "GET",
                path: "/apps",
                summary: "List apps",
                response: z.array(app),
            }),
        ).toThrow(TypeError);
    });

    it("requires a rate limit on a public contract, and takes one", () => {
        expect(() =>
            // @ts-expect-error Anyone may call a public contract, so it says how often.
            defineContract({
                surface: "app",
                method: "POST",
                path: "/auth/register",
                summary: "Register",
                response: z.object({}),
                access: { kind: "public" },
            }),
        ).toThrow("a public contract needs rateLimit");
        const limited = defineContract({
            surface: "app",
            method: "POST",
            path: "/auth/register",
            summary: "Register",
            response: z.object({}),
            access: { kind: "public" },
            rateLimit: { key: "ip", max: 5, windowSeconds: 60 },
        });
        expect(limited.rateLimit?.max).toBe(5);
    });
});
