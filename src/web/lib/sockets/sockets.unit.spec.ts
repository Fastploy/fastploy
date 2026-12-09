import { replicaTerminalSocket } from "./sockets";

describe("pod terminal socket", () => {
    it("stays disconnected until a Terminal session starts", () => {
        expect(replicaTerminalSocket.active).toBe(false);
        expect(replicaTerminalSocket.io.opts.autoConnect).toBe(false);
        expect(replicaTerminalSocket.io.opts.reconnection).toBe(false);
        expect(replicaTerminalSocket.io.opts.transports).toHaveLength(1);
    });
});
