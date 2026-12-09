import type http from "node:http";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { mapError } from "@/api/problem";
import runtimeClient, { type ReplicaTarget } from "@/server/runtime/runtime-client";
import { getIdentityFromApiKeyHeader } from "@/server/utils/requester-identity.utils";
import { ApiUnauthorizedException, ForbiddenException, ServiceException } from "@/shared/model/service.exception.model";
import { tunnelDatabase } from "./tunnel.routes";

export const TUNNEL_PATH = /^\/api\/database-tunnel\/([^/]+)$/;

type Target = { replica: ReplicaTarget; port: number };

/**
 * Refused when it carries an `Origin`. A refusal closes with 4000 plus the status the REST API would answer, and the
 * problem's detail as the reason.
 */
class DatabaseTunnel {
    private readonly clients = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

    attach(server: http.Server) {
        server.on("upgrade", (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
            const appId = TUNNEL_PATH.exec(new URL(request.url ?? "/", "http://fastploy.internal").pathname)?.[1];
            if (!appId) return;
            this.clients.handleUpgrade(request, socket, head, (connection) => {
                void this.connect(connection, request, decodeURIComponent(appId));
            });
        });
    }

    async connect(connection: WebSocket, request: http.IncomingMessage, appId: string) {
        // What the client sends before the forward opens waits in the socket.
        connection.pause();
        let upstream: WebSocket | undefined;
        connection.on("close", () => upstream?.close());
        try {
            const { replica, port } = await this.target(request, appId);
            upstream = await runtimeClient.forward(replica, port, (data) => {
                if (connection.readyState === connection.OPEN) connection.send(data, { binary: true });
            });
            const opened = upstream;
            connection.on("message", (data: RawData) => opened.send(data as Buffer, { binary: true }));
            // The Agent closes with 1011 when nothing answers on the database's port.
            opened.on("close", (code: number, reason: Buffer) =>
                code === 1011 ? connection.close(4400, closeReason(String(reason))) : connection.close(1000),
            );
            if (connection.readyState !== connection.OPEN) opened.close();
        } catch (error) {
            const problem = mapError(error);
            const { detail } = (await problem.json()) as { detail?: string };
            connection.close(4000 + problem.status, closeReason(detail ?? ""));
        } finally {
            // Closing needs the client's answer read too.
            connection.resume();
        }
    }

    private async target(request: http.IncomingMessage, appId: string): Promise<Target> {
        // Only a browser sends an Origin, and a page must never reach a database with a key it does not hold.
        if (request.headers.origin !== undefined)
            throw new ForbiddenException("Open a database tunnel with fastploy db connect.");
        const identity = await getIdentityFromApiKeyHeader(
            request.headers.authorization ?? null,
            request.headers["user-agent"],
        );
        if (!identity) throw new ApiUnauthorizedException();
        const { app, database } = await tunnelDatabase(identity, appId);
        const replicas = await runtimeClient.liveReplicas(app.id);
        const running =
            replicas.find(({ phase, ready }) => phase === "RUNNING" && ready) ??
            replicas.find(({ phase }) => phase === "RUNNING");
        if (!running) throw new ServiceException(`${app.name} is not running. Start it, then connect again.`);
        return { replica: running, port: database.port };
    }
}

/** A WebSocket close reason allows 123 bytes; never cut inside a character. */
function closeReason(text: string) {
    return new TextDecoder().decode(Buffer.from(text).subarray(0, 123), { stream: true });
}

const databaseTunnel = new DatabaseTunnel();
export default databaseTunnel;
