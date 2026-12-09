import http from "node:http";
import type { AddressInfo } from "node:net";
import { REQUEST_TARGET_HEADER, toWebHeaders } from "@/server/utils/http-headers.utils";

type RouteContext = { params: Promise<Record<string, string>> };
type AgentRoute = {
    method: string;
    path: RegExp;
    /** The names of `path`'s groups, which the handler gets as params. */
    params?: string[];
    handler(request: Request, context: RouteContext): Response | Promise<Response>;
};
/** Arranges or reads the control plane's state for a Go contract test, as an operator's action would. */
type ContractStep = (input: Record<string, unknown>) => Promise<unknown>;

const CONTRACT_PREFIX = "/__contract/";

/**
 * Serves Web-standard route handlers on a loopback port the way the custom server does, converting each request to a Web
 * `Request` whose signal aborts when the client goes away, and writing the `Response` back. `/__contract/<step>`
 * runs a test step instead. `onAnswer` sees a copy of every route's answer, by method and path.
 */
export async function startAgentProtocolServer(
    routes: AgentRoute[],
    steps: Record<string, ContractStep>,
    onAnswer: (path: string, response: Response) => void,
) {
    const server = http.createServer((incoming, outgoing) => {
        void serve(incoming, outgoing, routes, steps, onAnswer).catch((error: unknown) => {
            // Once the answer has started, a status can no longer change: end it short instead.
            if (outgoing.headersSent) outgoing.end();
            else outgoing.writeHead(500, { "content-type": "text/plain" }).end(String(error));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
        server,
        url: `http://127.0.0.1:${port}`,
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}

async function serve(
    incoming: http.IncomingMessage,
    outgoing: http.ServerResponse,
    routes: AgentRoute[],
    steps: Record<string, ContractStep>,
    onAnswer: (path: string, response: Response) => void,
) {
    // The target as sent, as the API's host records it.
    incoming.headers[REQUEST_TARGET_HEADER] = incoming.url ?? "";
    const url = new URL(incoming.url ?? "/", "http://127.0.0.1");
    const body = await readBody(incoming);
    if (url.pathname.startsWith(CONTRACT_PREFIX)) {
        const step = steps[url.pathname.slice(CONTRACT_PREFIX.length)];
        if (!step) {
            outgoing.writeHead(404).end(`No contract step ${url.pathname}`);
            return;
        }
        const result = await step(body.length ? JSON.parse(body.toString("utf8")) : {});
        outgoing.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result ?? {}));
        return;
    }
    const route = routes.find(({ method, path }) => method === incoming.method && path.test(url.pathname));
    if (!route) {
        outgoing.writeHead(404).end(`No Agent route ${incoming.method} ${url.pathname}`);
        return;
    }
    const values = route.path.exec(url.pathname)?.slice(1) ?? [];
    const params = Object.fromEntries((route.params ?? []).map((name, index) => [name, values[index]]));
    const response = await route.handler(toRequest(incoming, outgoing, url, body), {
        params: Promise.resolve(params),
    });
    onAnswer(`${incoming.method} ${url.pathname}`, response.clone());
    await writeResponse(response, outgoing);
}

async function readBody(incoming: http.IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
}

function toRequest(incoming: http.IncomingMessage, outgoing: http.ServerResponse, url: URL, body: Buffer) {
    const abort = new AbortController();
    outgoing.on("close", () => abort.abort());
    const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
    return new Request(url, {
        method: incoming.method,
        headers: toWebHeaders(incoming.headers),
        body: hasBody ? new Uint8Array(body) : undefined,
        signal: abort.signal,
    });
}

async function writeResponse(response: Response, outgoing: http.ServerResponse) {
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
}
