import * as z from "zod";
import { defineContract } from "./contract";
import { keys } from "./keys";

const ports = defineContract({
    surface: "app",
    method: "GET",
    path: "/apps/:appId/ports",
    summary: "An App's ports",
    params: z.object({ appId: z.string() }),
    query: z.object({ protocol: z.enum(["tcp", "udp"]).optional() }),
    response: z.array(z.object({ port: z.number() })),
    access: { kind: "resource", resource: "app", param: "appId", level: "read" },
});
const app = defineContract({
    surface: "app",
    method: "GET",
    path: "/apps/:appId",
    summary: "An App",
    params: z.object({ appId: z.string() }),
    response: z.object({ id: z.string() }),
    access: { kind: "resource", resource: "app", param: "appId", level: "read" },
});
const projects = defineContract({
    surface: "v1",
    method: "GET",
    path: "/projects",
    summary: "Projects",
    response: z.array(z.object({ id: z.string() })),
    access: { kind: "signedIn" },
});

describe("query keys", () => {
    it("names a query by its surface, its path with the parameters in it, and its query", () => {
        expect(keys.of(ports, { params: { appId: "app-web" } })).toEqual(["app", "apps", "app-web", "ports", {}]);
        expect(keys.of(ports, { params: { appId: "app-web" }, query: { protocol: "udp" } })).toEqual([
            "app",
            "apps",
            "app-web",
            "ports",
            { protocol: "udp" },
        ]);
        expect(keys.of(projects)).toEqual(["v1", "projects", {}]);
    });

    it("gives a prefix without the query, which covers every query under it", () => {
        const appPrefix = keys.prefix(app, { appId: "app-web" });
        expect(appPrefix).toEqual(["app", "apps", "app-web"]);
        const portsKey = keys.of(ports, { params: { appId: "app-web" }, query: { protocol: "tcp" } });
        // TanStack Query matches a prefix element by element.
        expect(portsKey.slice(0, appPrefix.length)).toEqual(appPrefix);
        expect(keys.prefix(ports, { appId: "app-web" })).toEqual(["app", "apps", "app-web", "ports"]);
    });

    it("keeps a parameter as one segment even when it holds a slash", () => {
        expect(keys.prefix(app, { appId: "a/b" })).toEqual(["app", "apps", "a/b"]);
    });
});
