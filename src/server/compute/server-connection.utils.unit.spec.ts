import {
    computeStatusFrom,
    SERVER_OFFLINE_AFTER_MS,
    SERVER_QUIET_MS,
    serverConnected,
    serverForgettable,
    serverOffline,
} from "./server-connection.utils";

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

describe("serverOffline", () => {
    it("never counts a Server with a session offline", () => {
        expect(serverOffline({ sessionOpen: true, heartbeatAt: null, lastSeenAt: null }, now)).toBe(false);
    });

    it("counts a Server offline once its latest contact, heartbeat or poll, is older than the limit", () => {
        const old = ago(SERVER_OFFLINE_AFTER_MS + 1);
        expect(serverOffline({ sessionOpen: false, heartbeatAt: old, lastSeenAt: old }, now)).toBe(true);
        expect(serverOffline({ sessionOpen: false, heartbeatAt: old, lastSeenAt: ago(60_000) }, now)).toBe(false);
        expect(serverOffline({ sessionOpen: false, heartbeatAt: ago(60_000), lastSeenAt: old }, now)).toBe(false);
        expect(serverOffline({ sessionOpen: false, heartbeatAt: null, lastSeenAt: null }, now)).toBe(true);
    });
});

describe("serverForgettable", () => {
    const active = {
        status: "ACTIVE",
        lostAt: null,
        lastSeenAt: ago(60_000),
        agentSessions: [],
        eventCursor: { heartbeatAt: ago(60_000) },
    };

    it("lets a Server whose removal stopped or that was taken offline go", () => {
        for (const status of ["ERROR", "DECOMMISSIONING", "OFFLINE"]) {
            expect(serverForgettable({ ...active, status, agentSessions: [{ id: "session" }] }, now)).toBe(true);
        }
    });

    it("lets an active Server go once the failure detector lost it or it is offline", () => {
        expect(serverForgettable({ ...active, lostAt: ago(1_000) }, now)).toBe(true);
        const quiet = ago(SERVER_OFFLINE_AFTER_MS + 1);
        expect(serverForgettable({ ...active, lastSeenAt: quiet, eventCursor: { heartbeatAt: quiet } }, now)).toBe(
            true,
        );
        expect(serverForgettable({ ...active, lastSeenAt: null, eventCursor: null }, now)).toBe(true);
    });

    it("keeps an active Server Fastploy heard from recently, or that holds a session", () => {
        expect(serverForgettable(active, now)).toBe(false);
        expect(serverForgettable({ ...active, lastSeenAt: null, agentSessions: [{ id: "session" }] }, now)).toBe(
            false,
        );
    });
});
