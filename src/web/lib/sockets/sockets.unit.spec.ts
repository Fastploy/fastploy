import { replicaTerminalSocket } from "./sockets";

describe("pod terminal socket", () => {
    it("stays disconnected until a shell opens", () => {
        expect(replicaTerminalSocket.active).toBe(false);
        expect(replicaTerminalSocket.io.opts.autoConnect).toBe(false);
        expect(replicaTerminalSocket.io.opts.reconnection).toBe(false);
        expect(replicaTerminalSocket.io.opts.transports).toHaveLength(1);
    });
});
