import { once } from "node:events";
import net from "node:net";
import { InternetRefusedError, installInternetGuard, isLocalAddress } from "./internet-guard.utils";

// public.test resolves to a public address, as a real name on the internet would; every other name resolves as usual.
vi.mock("node:dns", async (importOriginal) => {
    const dns = await importOriginal<typeof import("node:dns")>();
    const lookup = (hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
        if (hostname !== "public.test") return dns.lookup(hostname, options, callback as never);
        if (options.all) callback(null, [{ address: "140.82.112.3", family: 4 }], 4);
        else callback(null, "140.82.112.3", 4);
    };
    return { ...dns, default: { ...dns, lookup }, lookup };
});

const fakeLookup =
    (address: string): NonNullable<net.TcpSocketConnectOpts["lookup"]> =>
    (_hostname, options, callback) => {
        if (options.all) callback(null, [{ address, family: 4 }] as never, 4);
        else callback(null, address, 4);
    };

describe("internet guard", () => {
    let restore: () => void = () => {};
    afterEach(() => restore());

    it("counts loopback, private, link-local and Tailscale addresses as local, and public ones not", () => {
        for (const address of ["127.0.0.1", "10.1.2.3", "172.20.0.2", "192.168.1.5", "100.101.1.2", "::1", "fd00::1"]) {
            expect(isLocalAddress(address), address).toBe(true);
        }
        for (const address of ["1.1.1.1", "203.0.113.5", "172.32.0.1", "2606:4700::1111", "::ffff:8.8.8.8"]) {
            expect(isLocalAddress(address), address).toBe(false);
        }
        expect(isLocalAddress("::ffff:127.0.0.1")).toBe(true);
    });

    it("refuses a socket to a public address and to a name that resolves to one, with the address", async () => {
        restore = installInternetGuard({});
        expect(() => net.connect({ host: "203.0.113.5", port: 443 })).toThrow(
            "Integration tests do not reach the internet: 203.0.113.5:443.",
        );
        const socket = net.connect({ host: "github.com", port: 443, lookup: fakeLookup("140.82.112.3") });
        const [error] = await once(socket, "error");
        expect(error).toBeInstanceOf(InternetRefusedError);
        expect(error.message).toContain("github.com:443 (140.82.112.3)");
    });

    it("refuses socket.connect(port, host) to a name that resolves to a public address", async () => {
        restore = installInternetGuard({});
        expect(() => new net.Socket().connect(443, "203.0.113.5")).toThrow(InternetRefusedError);
        const socket = new net.Socket().connect(443, "public.test");
        const [error] = await once(socket, "error");
        expect(error).toBeInstanceOf(InternetRefusedError);
        expect(error.message).toContain("public.test:443 (140.82.112.3)");
    });

    it("lets a socket reach a name that resolves to loopback", async () => {
        const server = net.createServer((connection) => connection.end());
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        restore = installInternetGuard({});
        const { port } = server.address() as net.AddressInfo;
        const socket = net.connect({ host: "registry.test", port, lookup: fakeLookup("127.0.0.1") });
        await once(socket, "connect");
        socket.destroy();
        server.close();
    });

    it("rethrows fetch's failure as the refusal, which names what the test reached", async () => {
        const refused = new InternetRefusedError("Integration tests do not reach the internet: api.cloudflare.com:443");
        vi.stubGlobal("fetch", async () => {
            throw new TypeError("fetch failed", { cause: refused });
        });
        restore = installInternetGuard({});
        await expect(fetch("https://api.cloudflare.com/client/v4/ips")).rejects.toBe(refused);
        restore();
        vi.unstubAllGlobals();
    });
});
