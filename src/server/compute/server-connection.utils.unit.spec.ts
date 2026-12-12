import {
    computeOutage,
    computeStatusFrom,
    offlineJudged,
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
    beforeEach(() => vi.spyOn(process, "uptime").mockReturnValue(3600));
    afterEach(() => vi.restoreAllMocks());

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

    it("counts no Server offline before the control plane has run as long as the limit, while Agents reconnect", () => {
        vi.spyOn(process, "uptime").mockReturnValue(SERVER_OFFLINE_AFTER_MS / 1000 - 1);
        expect(offlineJudged()).toBe(false);
        expect(serverOffline({ sessionOpen: false, heartbeatAt: null, lastSeenAt: null }, now)).toBe(false);
    });
});

describe("serverForgettable", () => {
    beforeEach(() => vi.spyOn(process, "uptime").mockReturnValue(3600));
    afterEach(() => vi.restoreAllMocks());

    const quiet = ago(SERVER_OFFLINE_AFTER_MS + 1);
    const active = {
        status: "ACTIVE",
        lostAt: null,
        lastSeenAt: ago(60_000),
        agentSessions: [],
        eventCursor: { heartbeatAt: ago(60_000) },
    };
    const gone = { ...active, lastSeenAt: quiet, eventCursor: { heartbeatAt: quiet } };

    it("lets a Server whose removal stopped or that was taken offline go, even during an outage", () => {
        for (const status of ["ERROR", "DECOMMISSIONING", "OFFLINE"]) {
            const server = { ...active, status, agentSessions: [{ id: "session" }] };
            expect(serverForgettable(server, now, true)).toBe(true);
        }
    });

    it("never forgets a Server that has not joined or is already gone", () => {
        expect(serverForgettable({ ...gone, status: "ENROLLING" }, now, false)).toBe(false);
        expect(serverForgettable({ ...gone, status: "CLEANED" }, now, false)).toBe(false);
    });

    it("lets an active Server go once the failure detector lost it or it is offline", () => {
        expect(serverForgettable({ ...active, lostAt: ago(1_000) }, now, false)).toBe(true);
        expect(serverForgettable(gone, now, false)).toBe(true);
        expect(serverForgettable({ ...active, lastSeenAt: null, eventCursor: null }, now, false)).toBe(true);
    });

    it("keeps an active Server Fastploy heard from recently, that holds a session, or that went quiet in an outage", () => {
        expect(serverForgettable(active, now, false)).toBe(false);
        const connected = { ...active, lastSeenAt: null, agentSessions: [{ id: "session" }] };
        expect(serverForgettable(connected, now, false)).toBe(false);
        expect(serverForgettable(gone, now, true)).toBe(false);
        expect(serverForgettable({ ...active, lostAt: ago(1_000) }, now, true)).toBe(false);
    });

    it("keeps every Server while the control plane has just started", () => {
        vi.spyOn(process, "uptime").mockReturnValue(10);
        expect(serverForgettable(gone, now, false)).toBe(false);
    });
});

describe("computeOutage", () => {
    beforeEach(() => vi.spyOn(process, "uptime").mockReturnValue(3600));
    afterEach(() => vi.restoreAllMocks());

    const server = (heard: Date | null, status = "ACTIVE") => ({
        status,
        lostAt: null,
        lastSeenAt: heard,
        agentSessions: [],
        eventCursor: null,
    });
    const quiet = ago(SERVER_OFFLINE_AFTER_MS + 1);

    it("is an outage only when every active Server of several is offline", () => {
        expect(computeOutage([server(quiet), server(quiet)], now)).toBe(true);
        expect(computeOutage([server(quiet), server(ago(1_000))], now)).toBe(false);
        expect(computeOutage([server(quiet), server(ago(1_000), "ERROR")], now)).toBe(false);
    });

    it("is never an outage with a single Server, which may simply be gone", () => {
        expect(computeOutage([server(quiet)], now)).toBe(false);
    });
});
