import type http from "node:http";
import type { Duplex } from "node:stream";
import { type WebSocket, WebSocketServer } from "ws";
import { tunnelAppId } from "@/api/host/upgrades";
import { mapError } from "@/api/problem";
import runtimeClient, { type ReplicaTarget } from "@/server/runtime/runtime-client";
import { relay } from "@/server/utils/flow-control.utils";
import { getIdentityFromApiKeyHeader } from "@/server/utils/requester-identity.utils";
import {
    ApiUnauthorizedException,
    ForbiddenException,
    ServiceException,
    TooManyRequestsException,
} from "@/shared/model/service.exception.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { tunnelDatabase } from "./tunnel.routes";

/** Tunnels being opened at once, most of them before their key was read. */
const MAX_OPENING = 200;
/** How long a client may leave a close unanswered. */
const CLOSE_TIMEOUT_MS = 5_000;

type Target = { replica: ReplicaTarget; port: number };

/**
 * Refused when it carries an `Origin`. The WebSocket opens only once the database's side is open. A refusal opens it
 * only to say why, since a WebSocket client cannot read the HTTP answer: it closes with 4000 plus the status the REST
 * API would answer, and the problem's detail as the reason.
 */
class DatabaseTunnel {
    private readonly clients = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    private readonly refusals = new WebSocketServer({
        noServer: true,
        maxPayload: 1024,
        closeTimeout: CLOSE_TIMEOUT_MS,
    } as ConstructorParameters<typeof WebSocketServer>[0]);
    private opening = 0;

    attach(server: http.Server) {
        server.on("upgrade", (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
            const appId = tunnelAppId(request.url);
            if (appId) CatchUtils.detach(this.serve(request, socket, head, appId), "[Database tunnel] Opening one");
        });
    }

    private async serve(request: http.IncomingMessage, socket: Duplex, head: Buffer, appId: string) {
        let upstream: WebSocket;
        this.opening += 1;
        try {
            const { replica, port } = await this.target(request, appId);
            upstream = await runtimeClient.forward(replica, port);
        } catch (error) {
            return this.refuse(request, socket, head, error);
        } finally {
            this.opening -= 1;
        }
        // For a client that left meanwhile, or whose handshake is refused.
        const drop = () => upstream.terminate();
        if (socket.destroyed) return drop();
        socket.once("close", drop);
        this.clients.handleUpgrade(request, socket, head, (connection) => {
            socket.off("close", drop);
            join(connection, upstream);
        });
    }

    private async refuse(request: http.IncomingMessage, socket: Duplex, head: Buffer, error: unknown) {
        const problem = mapError(error);
        const { detail } = (await problem.json()) as { detail?: string };
        this.refusals.handleUpgrade(request, socket, head, (connection) => {
            ignoreErrors(connection);
            connection.close(4000 + problem.status, closeReason(detail ?? ""));
        });
    }

    private async target(request: http.IncomingMessage, appId: string): Promise<Target> {
        if (this.opening > MAX_OPENING)
            throw new TooManyRequestsException("Too many database tunnels are opening. Try again in a moment.");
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

function join(connection: WebSocket, upstream: WebSocket) {
    ignoreErrors(connection);
    relay(connection, upstream);
    relay(upstream, connection);
    connection.on("close", () => upstream.close());
    // The Agent closes with 1011 when nothing answers on the database's port.
    upstream.on("close", (code: number, reason: Buffer) =>
        code === 1011 ? connection.close(4400, closeReason(String(reason))) : connection.close(1000),
    );
    if (upstream.readyState === upstream.CLOSED) connection.close(1000);
    upstream.resume();
}

/** A frame that breaks the protocol, such as one past `maxPayload`, closes its connection by itself. */
function ignoreErrors(connection: WebSocket) {
    connection.on("error", () => undefined);
}

/** A WebSocket close reason allows 123 bytes; never cut inside a character. */
function closeReason(text: string) {
    return new TextDecoder().decode(Buffer.from(text).subarray(0, 123), { stream: true });
}

const databaseTunnel = new DatabaseTunnel();
export default databaseTunnel;
