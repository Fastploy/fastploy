import { Readable } from "node:stream";
import type { FastifyReply, FastifyRequest } from "fastify";
import { REQUEST_TARGET_HEADER, toWebHeaders } from "@/server/utils/http-headers.utils";

const BODYLESS = new Set(["GET", "HEAD"]);

/**
 * The body is the request's own stream, unread, so a webhook verifies the bytes that were sent. The target is the one
 * the client sent, before any URL parser folds `..` or drops an empty `?`: signed requests are verified over it.
 */
export function toWebRequest(request: FastifyRequest, signal: AbortSignal): Request {
    const target = request.raw.url ?? "/";
    const headers = toWebHeaders(request.raw.headers);
    headers.set(REQUEST_TARGET_HEADER, target);
    const protocol = headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || request.protocol;
    const url = new URL(target, `${protocol}://${headers.get("host") ?? "localhost"}`);
    const body = BODYLESS.has(request.method) ? undefined : (Readable.toWeb(request.raw) as ReadableStream<Uint8Array>);
    // A streamed body needs `duplex`, which the DOM library's RequestInit does not declare yet.
    const init: RequestInit & { duplex: "half" } = { method: request.method, headers, body, duplex: "half", signal };
    return new Request(url, init);
}

export function responseSignal(reply: FastifyReply): AbortSignal {
    const controller = new AbortController();
    reply.raw.once("close", () => controller.abort());
    return controller.signal;
}
