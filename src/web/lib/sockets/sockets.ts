import { Manager } from "socket.io-client";

const manager = new Manager({
    autoConnect: false,
    reconnection: false,
    transports: ["websocket"],
});
export const replicaTerminalSocket = manager.socket("/replica-terminal");

// Live changes reconnect on their own; a dropped terminal must not.
const liveChangesManager = new Manager({ autoConnect: false, transports: ["websocket"] });
export const liveChangesSocket = liveChangesManager.socket("/live-changes");
