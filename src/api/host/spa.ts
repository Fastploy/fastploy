import { readFile } from "node:fs/promises";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { toWebHeaders } from "@/server/utils/http-headers.utils";
import { signInRedirect } from "./sign-in-redirect";

const WEB_ROOT = path.join(process.cwd(), "dist/web");

const isPage = (request: FastifyRequest) =>
    (request.method === "GET" || request.method === "HEAD") && !request.url.startsWith("/api/");

/** In development Vite also serves the modules: only a document is a page there. */
const isDocument = (request: FastifyRequest) => (request.headers.accept ?? "").includes("text/html");

function redirectedToSignIn(request: FastifyRequest, reply: FastifyReply) {
    const target = signInRedirect(request.url, toWebHeaders(request.headers));
    if (!target) return false;
    void reply.redirect(target, 307);
    return true;
}

function notFound(reply: FastifyReply) {
    return reply.code(404).send({ message: "Not found" });
}

/**
 * Hashed assets never change, so browsers keep them; `index.html` is asked again each time, so a release reaches the
 * next page load.
 */
export async function serveDashboard(app: FastifyInstance, { dev }: { dev: boolean }) {
    if (dev) return serveFromVite(app);
    await app.register(fastifyStatic, {
        root: WEB_ROOT,
        wildcard: false,
        index: false,
        setHeaders: (reply, file) => {
            if (file.includes(`${path.sep}assets${path.sep}`))
                reply.header("Cache-Control", "public, max-age=31536000, immutable");
        },
    });
    const index = await readFile(path.join(WEB_ROOT, "index.html"), "utf8");
    app.setNotFoundHandler((request, reply) => {
        if (!isPage(request)) return notFound(reply);
        if (redirectedToSignIn(request, reply)) return reply;
        return reply.header("Cache-Control", "no-cache").type("text/html; charset=utf-8").send(index);
    });
}

async function serveFromVite(app: FastifyInstance) {
    const { createServer } = await import("vite");
    const vite = await createServer({
        configFile: path.join(process.cwd(), "vite.config.mts"),
        appType: "spa",
        server: { middlewareMode: true, hmr: { server: app.server } },
    });
    app.addHook("onClose", () => vite.close());
    app.setNotFoundHandler((request, reply) => {
        if (request.url.startsWith("/api/")) return notFound(reply);
        if (isPage(request) && isDocument(request) && redirectedToSignIn(request, reply)) return reply;
        reply.hijack();
        vite.middlewares(request.raw, reply.raw, () => {
            reply.raw.statusCode = 404;
            reply.raw.end();
        });
        return reply;
    });
}
