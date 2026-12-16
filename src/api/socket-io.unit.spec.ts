import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { io as connect } from "socket.io-client";
import WebSocket from "ws";
import userSessionService from "@/server/auth/user-session.service";
import { closeHttpServer } from "@/server/utils/http-headers.utils";
import { required } from "@/shared/utils/required.utils";

vi.mock("@/server/apps/terminal.service", () => ({ default: { streamTerminal: vi.fn() } }));
vi.mock("@/server/auth/user-session.service", () => ({ default: { getFromHeaders: vi.fn() } }));
vi.mock("@/server/utils/stream-access.utils", () => ({
    recheckStreamAccess: vi.fn(() => () => undefined),
    recheckTerminals: vi.fn(),
}));
vi.mock("@/server/compute/server-terminal-bridge", () => ({ default: { attach: vi.fn(), serveBrowser: vi.fn() } }));

import { liveChanges } from "@/server/utils/live-changes.utils";
import { recheckTerminals } from "@/server/utils/stream-access.utils";
import socketIoServer from "./socket-io";

describe("Socket.IO shutdown", () => {
    it("does not wait for a request that is still streaming, so the HTTP server's deadline decides", async () => {
        vi.stubEnv("PUBLIC_URL", "https://fastploy.example.com");
        const server = createServer((request, response) => {
            if (request.url?.startsWith("/socket.io")) return;
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.write("data: first\n\n");
        });
        socketIoServer.initialize(server);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        const reader = required((await fetch(`http://127.0.0.1:${port}/logs`)).body).getReader();
        await reader.read();
        const started = Date.now();

        expect(socketIoServer.shutdown()).toBeUndefined();
        await closeHttpServer(server, 100);

        expect(Date.now() - started).toBeLessThan(2_000);
        await expect(reader.read()).rejects.toThrow();
        vi.unstubAllEnvs();
    });
});

it("checks an Organization's open terminals when it changes, and all of them after changes were lost", () => {
    const subscribe = vi.spyOn(liveChanges, "subscribe").mockReturnValue(() => undefined);
    vi.stubEnv("PUBLIC_URL", "https://fastploy.example.com");
    onTestFinished(() => {
        socketIoServer.shutdown();
        subscribe.mockRestore();
        vi.unstubAllEnvs();
    });
    socketIoServer.initialize(createServer());
    const [changed, reconnected] = subscribe.mock.calls[0] ?? [];

    changed?.({ topic: "app", id: "app-1" });
    expect(recheckTerminals).not.toHaveBeenCalled();
    changed?.({ topic: "organization", id: "org-1", kind: "members" });
    expect(recheckTerminals).toHaveBeenLastCalledWith("org-1");
    reconnected?.();
    expect(recheckTerminals).toHaveBeenLastCalledWith();
});

describe("Socket.IO handshake", () => {
    async function listening() {
        const server = createServer();
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        vi.stubEnv("PUBLIC_URL", origin);
        socketIoServer.initialize(server);
        onTestFinished(async () => {
            socketIoServer.shutdown();
            await closeHttpServer(server, 100);
            vi.unstubAllEnvs();
        });
        return origin;
    }

    function handshake(url: string, origin: string) {
        const socket = connect(`${url}/live-changes`, {
            transports: ["websocket"],
            extraHeaders: { origin, cookie: "better-auth.session_token=t" },
            reconnection: false,
        });
        return new Promise<string>((resolve) => {
            socket.on("connect", () => resolve("connected"));
            socket.on("connect_error", (error) => resolve(error.message));
        }).finally(() => socket.disconnect());
    }

    it("reads the session from its cookie on the handshake, extending it as any read may", async () => {
        const url = await listening();
        vi.mocked(userSessionService.getFromHeaders).mockResolvedValue({ userId: "u", organizationId: "o" } as never);
        await expect(handshake(url, url)).resolves.toBe("connected");
        const [headers, options] = vi.mocked(userSessionService.getFromHeaders).mock.calls[0] ?? [];
        expect(headers?.get("cookie")).toBe("better-auth.session_token=t");
        expect(options).toBeUndefined();
    });

    const upgrade = (url: string) =>
        new WebSocket(`${url.replace("http", "ws")}/socket.io/?EIO=4&transport=websocket`, { origin: url });

    it("opens no WebSocket without a session", async () => {
        const url = await listening();
        vi.mocked(userSessionService.getFromHeaders).mockReset().mockResolvedValue(null);
        const [, response] = await once(upgrade(url), "unexpected-response");
        expect(response.statusCode).toBe(400);
        response.destroy();
    });

    it.each([
        ["text that is no packet", "\u0000{"],
        ["an event that is not a list", '42/live-changes,{"0":'],
        ["an event named error", '42/live-changes,["error","x"]'],
        ["a message past the limit", "4".repeat(2_000_000)],
    ])("ends at most the connection that sends %s", async (_case, sent) => {
        const url = await listening();
        vi.mocked(userSessionService.getFromHeaders).mockReset();
        vi.mocked(userSessionService.getFromHeaders).mockResolvedValue({ userId: "u", organizationId: "o" } as never);
        const socket = upgrade(url);
        socket.on("error", () => undefined);
        await once(socket, "message");
        socket.send("40/live-changes,");
        await once(socket, "message");
        socket.send(sent);
        await expect(handshake(url, url)).resolves.toBe("connected");
        socket.terminate();
    });

    it("refuses a handshake with no session, and one from another origin before reading any", async () => {
        const url = await listening();
        vi.mocked(userSessionService.getFromHeaders).mockReset().mockResolvedValue(null);
        await expect(handshake(url, url)).resolves.toBe("websocket error");
        vi.mocked(userSessionService.getFromHeaders).mockRejectedValue(new Error("database down"));
        await expect(handshake(url, url)).resolves.toBe("websocket error");
        vi.mocked(userSessionService.getFromHeaders).mockClear();
        await expect(handshake(url, "https://evil.example")).resolves.not.toBe("connected");
        expect(userSessionService.getFromHeaders).not.toHaveBeenCalled();
    });
});
