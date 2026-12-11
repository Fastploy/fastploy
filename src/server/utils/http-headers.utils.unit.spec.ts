import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { required } from "@/shared/utils/required.utils";
import { closeHttpServer, toWebHeaders } from "./http-headers.utils";

describe("toWebHeaders", () => {
    it("keeps single and repeated values and skips missing ones", () => {
        const headers = toWebHeaders({
            cookie: "session=abc",
            "x-forwarded-for": ["203.0.113.1", "198.51.100.2"],
            authorization: undefined,
        });

        expect(headers.get("cookie")).toBe("session=abc");
        expect(headers.get("x-forwarded-for")).toBe("203.0.113.1, 198.51.100.2");
        expect(headers.has("authorization")).toBe(false);
    });
});

describe("closeHttpServer", () => {
    it("cuts a request that is still streaming once the deadline passed, instead of waiting for it", async () => {
        const server = createServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write("data: first\n\n");
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        const response = await fetch(`http://127.0.0.1:${port}/logs`);
        const reader = required(response.body).getReader();
        await reader.read();
        const started = Date.now();

        await closeHttpServer(server, 100);

        expect(Date.now() - started).toBeLessThan(2_000);
        expect(server.listening).toBe(false);
        await expect(reader.read()).rejects.toThrow();
    });

    it("leaves a WebSocket whose client answers nothing once the deadline passed", async () => {
        const server = createServer();
        const upgraded = Promise.withResolvers<Duplex>();
        server.on("upgrade", (_request, socket) => upgraded.resolve(socket));
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        const asked = request({ port, headers: { connection: "Upgrade", upgrade: "websocket" } });
        asked.on("error", () => undefined).end();
        const socket = await upgraded.promise;
        onTestFinished(() => void socket.destroy());

        await closeHttpServer(server, 100);

        expect(server.listening).toBe(false);
        expect(socket.destroyed).toBe(false);
    });

    it("closes at once when only idle connections are open", async () => {
        const server = createServer((_req, res) => res.end("ok"));
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        await (await fetch(`http://127.0.0.1:${port}/`)).text();
        const started = Date.now();

        await closeHttpServer(server, 10_000);

        expect(Date.now() - started).toBeLessThan(2_000);
    });
});
