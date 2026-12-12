import type http from "node:http";
import { type Namespace, Server } from "socket.io";
import terminalService from "@/server/apps/terminal.service";
import userSessionService from "@/server/auth/user-session.service";
import serverTerminalBridge from "@/server/compute/server-terminal-bridge";
import { toWebHeaders } from "@/server/utils/http-headers.utils";
import { liveChanges } from "@/server/utils/live-changes.utils";
import { serveLiveChanges } from "@/server/utils/live-changes-socket.utils";
import { recheckTerminals } from "@/server/utils/stream-access.utils";
import { liveRoomsOf, refreshOfRoom } from "@/shared/api/live";
import { CatchUtils } from "@/shared/utils/catch.utils";

class SocketIoServer {
    private io?: Server;
    private stopLiveChanges?: () => void;

    initialize(server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse>) {
        const configuredUrl = process.env.PUBLIC_URL?.trim();
        if (!configuredUrl) throw new Error("PUBLIC_URL is required for Socket.IO.");
        const allowedOrigin = new URL(configuredUrl).origin;
        const io = new Server(server, {
            // Before the WebSocket opens, so nobody holds one without a session.
            allowRequest: (request, callback) => {
                if (request.headers.origin !== allowedOrigin) return callback(null, false);
                sessionOf(request).then(
                    (session) => callback(null, session !== null),
                    () => callback(null, false),
                );
            },
            destroyUpgrade: false,
        });
        this.io = io;
        const replicaTerminals = this.authenticated(io.of("/replica-terminal"));
        replicaTerminals.on("connection", (socket) => {
            terminalService.streamTerminal(socket);
        });

        this.authenticated(io.of("/server-terminal")).on("connection", (socket) =>
            serverTerminalBridge.serveBrowser(socket),
        );

        const liveChangesNamespace = this.authenticated(io.of("/live-changes"));
        liveChangesNamespace.on("connection", serveLiveChanges);
        this.stopLiveChanges = liveChanges.subscribe(
            (change) => {
                liveChangesNamespace.to(liveRoomsOf(change)).emit("changed", change);
                if (change.topic === "organization") recheckTerminals(change.id);
            },
            // Changes sent while the listening connection was down are lost: every open room reads everything again.
            () => {
                recheckTerminals();
                for (const room of liveChangesNamespace.adapter.rooms.keys())
                    for (const change of refreshOfRoom(room)) liveChangesNamespace.to(room).emit("changed", change);
            },
        );
    }

    /**
     * Socket.IO's close waits until every other connection on the shared HTTP server ended, so nothing waits for it:
     * the caller closes the HTTP server with a deadline.
     */
    shutdown() {
        this.stopLiveChanges?.();
        this.stopLiveChanges = undefined;
        const io = this.io;
        this.io = undefined;
        if (io) CatchUtils.detach(io.close(), "[Socket.IO] Closing");
    }

    private authenticated(namespace: Namespace) {
        namespace.use((socket, next) => {
            sessionOf(socket.request).then(
                (session) => {
                    if (!session) return next(new Error("Unauthorized"));
                    socket.data.userSession = session;
                    next();
                },
                () => next(new Error("Unauthorized")),
            );
        });
        return namespace;
    }
}

const sessionOf = async (request: http.IncomingMessage) =>
    userSessionService.getFromHeaders(toWebHeaders(request.headers));

const socketIoServer = new SocketIoServer();
export default socketIoServer;
