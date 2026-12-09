import { listeners, portMismatch } from "./listening-ports.utils";

// Captured from an HTTP echo server (80 on every address) and an App bound to 127.0.0.1:3000.
const tcp = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1 0000000000000000 100 0 0 10 0
   1: 0A2A0138:0050 0A2A0001:D4E2 01 00000000:00000000 00:00000000 00000000     0        0 2 1 0000000000000000 20 4 30 10 -1`;
const tcp6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 3 1 0000000000000000 100 0 0 10 0`;

describe("listeners", () => {
    it("reads listening sockets only, with their port and whether only the Replica reaches them", () => {
        expect(listeners(`${tcp}\n${tcp6}`)).toEqual([
            { port: 80, loopback: false },
            { port: 3000, loopback: true },
        ]);
        expect(listeners("")).toEqual([]);
    });
});

describe("portMismatch", () => {
    it("names the port the App listens on instead", () => {
        expect(portMismatch(8080, [{ port: 80, loopback: false }])).toBe(
            "The App listens on port 80, not 8080. Change the service's port to 80, or make the App listen on 8080.",
        );
    });

    it("says an App bound to 127.0.0.1 must listen on every address", () => {
        expect(portMismatch(3000, [{ port: 3000, loopback: true }])).toBe(
            "The App listens on port 3000 only inside its Replica (127.0.0.1), so nothing reaches it. Make it listen on 0.0.0.0:3000.",
        );
    });

    it("keeps waiting while the App listens nowhere yet, on the port already, or only inside the Replica elsewhere", () => {
        expect(portMismatch(8080, [])).toBeUndefined();
        expect(portMismatch(8080, [{ port: 8080, loopback: false }])).toBeUndefined();
        expect(portMismatch(8080, [{ port: 9090, loopback: true }])).toBeUndefined();
    });
});
