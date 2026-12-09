import { computeStatusFrom, SERVER_QUIET_MS, serverConnected } from "./server-connection.utils";

const now = new Date("2026-12-07T12:00:00Z");
const ago = (ms: number) => new Date(now.getTime() - ms);

describe("serverConnected", () => {
    it("counts a Server with a session as connected, whatever its heartbeat", () => {
        expect(serverConnected({ sessionOpen: true, heartbeatAt: null }, now)).toBe(true);
    });

    it("counts a Server without a session connected only while its heartbeat is recent", () => {
        expect(serverConnected({ sessionOpen: false, heartbeatAt: ago(SERVER_QUIET_MS) }, now)).toBe(true);
        expect(serverConnected({ sessionOpen: false, heartbeatAt: ago(SERVER_QUIET_MS + 1) }, now)).toBe(false);
        expect(serverConnected({ sessionOpen: false, heartbeatAt: null }, now)).toBe(false);
        expect(serverConnected({ sessionOpen: false }, now)).toBe(false);
    });
});

describe("computeStatusFrom", () => {
    it("is ready while any Server is connected and unreachable while none is", () => {
        expect(computeStatusFrom("UNREACHABLE", [false, true])).toBe("READY");
        expect(computeStatusFrom("READY", [false, false])).toBe("UNREACHABLE");
    });

    it("keeps the status of a Compute without an active Server", () => {
        expect(computeStatusFrom("READY", [])).toBe("READY");
        expect(computeStatusFrom("UNREACHABLE", [])).toBe("UNREACHABLE");
    });
});
