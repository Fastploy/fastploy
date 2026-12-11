import type { IncomingHttpHeaders, Server } from "node:http";

/** Keeps repeated values. */
export function toWebHeaders(incoming: IncomingHttpHeaders): Headers {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming)) {
        if (Array.isArray(value)) for (const item of value) headers.append(name, item);
        else if (value !== undefined) headers.set(name, value);
    }
    return headers;
}

/**
 * Before any URL parser folds `..` segments or drops an empty `?`. The API's host sets it on every request and replaces
 * any client copy; protocol 1's signed requests are verified over it.
 */
export const REQUEST_TARGET_HEADER = "x-fastploy-request-target";

/**
 * Idle keep-alive connections close at once; a running request, such as a never-ending log stream, gets `deadlineMs`,
 * then its connection is cut. The server does not count a WebSocket among its connections to cut, so one whose client
 * does not answer its close is left to the end of the process.
 */
export async function closeHttpServer(server: Server, deadlineMs: number): Promise<void> {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(() => {
        server.closeAllConnections();
        deadline.resolve();
    }, deadlineMs);
    await Promise.race([closed, deadline.promise]);
    clearTimeout(timer);
}
