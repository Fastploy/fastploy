import type http from "node:http";
import type { Duplex } from "node:stream";

const TUNNEL_PATH = /^\/api\/database-tunnel\/([\w-]+)$/;

/** Read as it was sent: a URL parser throws on paths that no client of Fastploy sends. */
export function tunnelAppId(url: string | undefined) {
    return TUNNEL_PATH.exec(url?.split("?", 1)[0] ?? "")?.[1];
}

/**
 * For every connection asking for another protocol, before whoever serves it: Node drops its own error listener with the
 * upgrade, so a client that goes away before the WebSocket is open would otherwise end the process. What nobody serves
 * is refused here. In development Vite serves its own.
 */
export function guardUpgrades(server: http.Server, { dev }: { dev: boolean }) {
    server.on("upgrade", (request: http.IncomingMessage, socket: Duplex) => {
        socket.on("error", () => socket.destroy());
        const served = request.url?.startsWith("/socket.io/") || tunnelAppId(request.url) !== undefined;
        if (!served && !dev) socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    });
}
