import { request } from "node:http";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { REQUEST_TARGET_HEADER } from "@/server/utils/http-headers.utils";

const handlers = vi.hoisted(() => ({ echo: vi.fn<(request: Request) => Promise<Response>>() }));
vi.mock("./routes", () => ({
    hostRoutes: [
        { methods: ["GET", "POST"], url: "/api/echo", handler: handlers.echo },
        { methods: ["GET"], url: "/api/prefix/*", handler: handlers.echo },
    ],
}));
vi.mock("./spa", () => ({ serveDashboard: vi.fn() }));

import { createHost } from "./server";

let app: FastifyInstance;
beforeEach(async () => {
    handlers.echo.mockReset();
    app = await createHost({ dev: false });
});
afterEach(() => app.close());

describe("the API's host", () => {
    it("hands the handler the request's own bytes and sends its response, every cookie included", async () => {
        handlers.echo.mockImplementation(async (incoming) => {
            const headers = new Headers({ "content-type": "text/plain" });
            headers.append("set-cookie", "a=1; Path=/");
            headers.append("set-cookie", "b=2; Path=/");
            return new Response(`${incoming.method} ${new URL(incoming.url).pathname} ${await incoming.text()}`, {
                status: 201,
                headers,
            });
        });
        const response = await app.inject({
            method: "POST",
            url: "/api/echo?x=1",
            headers: { "content-type": "application/json", host: "app.fastploy.test" },
            payload: '{"raw": true}',
        });
        expect(response.statusCode).toBe(201);
        expect(response.body).toBe('POST /api/echo {"raw": true}');
        expect(response.headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
        expect(response.headers["x-request-id"]).toEqual(expect.any(String));
        expect(handlers.echo.mock.calls[0]?.[0].url).toBe("http://app.fastploy.test/api/echo?x=1");
    });

    it("sends the security headers with every response, a handler's and a missing page's alike", async () => {
        handlers.echo.mockResolvedValue(new Response("ok", { headers: { "content-type": "text/plain" } }));
        for (const url of ["/api/echo", "/api/missing"]) {
            const { headers } = await app.inject({ url });
            expect(headers).toMatchObject({
                "strict-transport-security": "max-age=31536000; includeSubDomains",
                "x-content-type-options": "nosniff",
                "x-frame-options": "DENY",
                "content-security-policy": "frame-ancestors 'none'",
                "referrer-policy": "strict-origin-when-cross-origin",
            });
        }
    });

    it("matches a prefix's paths", async () => {
        handlers.echo.mockResolvedValue(new Response("ok"));
        expect((await app.inject({ url: "/api/prefix/a/b" })).body).toBe("ok");
    });

    it("answers a request whose handler failed with a 500 and logs its path without the query", async () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const failure = new Error("render failed");
        handlers.echo.mockRejectedValue(failure);
        const response = await app.inject({ url: "/api/echo?token=secret" });
        expect(response.statusCode).toBe(500);
        expect(response.body).toBe("Internal Server Error");
        expect(consoleError).toHaveBeenCalledWith("[Server] GET /api/echo failed:", failure);
        consoleError.mockRestore();
    });

    it("hands on the request target exactly as sent, replacing any copy the client sent", async () => {
        handlers.echo.mockResolvedValue(new Response("ok"));
        await app.listen({ port: 0, host: "127.0.0.1" });
        const { port } = app.server.address() as AddressInfo;
        await new Promise<void>((resolve, reject) => {
            request({ port, path: "/api/prefix/x/../installed?", headers: { [REQUEST_TARGET_HEADER]: "/forged" } })
                .on("response", (response) => response.resume().on("end", resolve))
                .on("error", reject)
                .end();
        });
        expect(handlers.echo.mock.calls[0]?.[0].headers.get(REQUEST_TARGET_HEADER)).toBe("/api/prefix/x/../installed?");
    });
});
