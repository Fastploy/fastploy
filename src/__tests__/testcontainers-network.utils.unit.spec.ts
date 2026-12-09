import net from "node:net";
import { reachPostgres } from "./testcontainers-network.utils";

const servers: net.Server[] = [];
const connections: net.Socket[] = [];

/** A server on a free loopback port that treats each connection as `handle` says; resolves with its port. */
async function serve(handle: (socket: net.Socket) => void): Promise<number> {
    const server = net.createServer((socket) => {
        connections.push(socket);
        handle(socket);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as net.AddressInfo).port;
}

afterEach(async () => {
    for (const socket of connections.splice(0)) socket.destroy();
    const closing = servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve)));
    await Promise.all(closing);
});

describe("reachPostgres", () => {
    it("says PostgreSQL answers when the server replies to its SSLRequest", async () => {
        const requests: unknown[] = [];
        const port = await serve((socket) =>
            socket.once("data", (request) => {
                requests.push(request);
                socket.end("N");
            }),
        );

        await expect(reachPostgres("127.0.0.1", port)).resolves.toBe("answers");
        expect(requests).toEqual([Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])]);
    });

    it("says the port is silent when it takes the connection and never answers, as a broken forward does", async () => {
        const port = await serve((socket) => socket.resume());

        await expect(reachPostgres("127.0.0.1", port, 100)).resolves.toBe("silent");
    });

    it("says the port is silent when it closes the connection without an answer", async () => {
        const port = await serve((socket) => socket.end());

        await expect(reachPostgres("127.0.0.1", port)).resolves.toBe("silent");
    });

    it("says the connection is refused when nothing listens", async () => {
        const port = await serve(() => undefined);
        await new Promise((resolve) => servers.pop()?.close(resolve));

        await expect(reachPostgres("127.0.0.1", port)).resolves.toBe("refused");
    });
});
