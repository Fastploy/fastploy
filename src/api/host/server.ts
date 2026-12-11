import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { withLogContext } from "@/server/utils/log-context.utils";
import { hostRoutes, type WebHandler } from "./routes";
import { serveDashboard } from "./spa";
import { guardUpgrades } from "./upgrades";
import { responseSignal, toWebRequest } from "./web-request";

function serve(handler: WebHandler) {
    return async (request: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
        const response = await handler(toWebRequest(request, responseSignal(reply)));
        return reply.send(response);
    };
}

/** Browsers ignore HSTS over plain HTTP, so local development is unaffected. */
const SECURITY_HEADERS = {
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "Referrer-Policy": "strict-origin-when-cross-origin",
};

/** For a request to arrive, headers and body: Fastify sets none, and a connection would stay as long as its client likes. */
const REQUEST_TIMEOUT_MS = 5 * 60_000;

/** Fastify parses no body: each handler reads its own request's stream. */
export async function createHost({ dev }: { dev: boolean }): Promise<FastifyInstance> {
    const app = Fastify({
        logger: false,
        genReqId: () => randomUUID(),
        routerOptions: { maxParamLength: 500 },
        requestTimeout: REQUEST_TIMEOUT_MS,
    });
    guardUpgrades(app.server, { dev });
    app.removeAllContentTypeParsers();
    app.addContentTypeParser("*", (_request, _payload, done) => done(null));
    app.addHook("onRequest", (request, reply, done) => {
        reply.headers(SECURITY_HEADERS);
        reply.header("X-Request-Id", request.id);
        withLogContext({ requestId: request.id }, done, { notes: true });
    });
    app.setErrorHandler((error, request, reply) => {
        console.error(`[Server] ${request.method} ${request.url.split("?")[0]} failed:`, error);
        if (reply.sent || reply.raw.headersSent) {
            reply.raw.destroy();
            return;
        }
        return reply.code(500).type("text/plain").send("Internal Server Error");
    });
    for (const { methods, url, handler } of hostRoutes) app.route({ method: methods, url, handler: serve(handler) });
    await serveDashboard(app, { dev });
    return app;
}
