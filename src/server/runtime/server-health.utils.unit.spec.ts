import {
    type Calm,
    declaredLost,
    type HealthFacts,
    hasReturned,
    healthOf,
    judgeCompute,
    latestContacts,
    latestHandshakes,
    lossSignals,
} from "./server-health.utils";

const NOW = new Date("2026-12-08T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const OBSERVING = ago(3_600_000);
const CALM: Calm = { at: OBSERVING, hold: "OBSERVING" };

const server = (id: string, quietMs: number, patch: Partial<HealthFacts> = {}): HealthFacts => ({
    id,
    sessionOpen: false,
    heartbeatAt: ago(quietMs),
    sessionClosedAt: ago(quietMs),
    peerContactAt: null,
    ...patch,
});

describe("healthOf", () => {
    it("is suspect at 30 s without a session and a heartbeat, and lost at 45 s", () => {
        expect(healthOf(server("a", 29_999), NOW, OBSERVING)).toBe("HEALTHY");
        expect(healthOf(server("a", 30_000), NOW, OBSERVING)).toBe("SUSPECT");
        expect(healthOf(server("a", 44_999), NOW, OBSERVING)).toBe("SUSPECT");
        expect(healthOf(server("a", 45_000), NOW, OBSERVING)).toBe("LOST");
    });

    it("keeps a Server whose session holds healthy, and one that never heartbeated out of it", () => {
        expect(healthOf(server("a", 600_000, { sessionOpen: true }), NOW, OBSERVING)).toBe("HEALTHY");
        expect(healthOf(server("a", 0, { heartbeatAt: null }), NOW, OBSERVING)).toBe("HEALTHY");
    });

    it("counts no quiet time from before the worker started observing", () => {
        expect(healthOf(server("a", 600_000), NOW, ago(40_000))).toBe("SUSPECT");
        expect(healthOf(server("a", 600_000), NOW, ago(45_000))).toBe("LOST");
    });
});

describe("judgeCompute", () => {
    it("declares a lost Server of a two-Server Compute lost: one of two is not more than half", () => {
        const judged = judgeCompute([server("a", 46_000), server("b", 5_000)], NOW, OBSERVING, CALM);
        expect(judged).toMatchObject({ lost: ["a"], partitioned: [], hold: undefined, massSuspicion: false });
        expect(judged.health).toEqual(
            new Map([
                ["a", "LOST"],
                ["b", "HEALTHY"],
            ]),
        );
    });

    it("declares nothing while more than half of a Compute turned suspect within 10 s", () => {
        const judged = judgeCompute(
            [server("a", 50_000), server("b", 45_000), server("c", 1_000)],
            NOW,
            OBSERVING,
            CALM,
        );
        expect(judged).toMatchObject({ lost: [], hold: "MASS_SUSPICION", massSuspicion: true });
        // Suspected 15 s apart, they are two failures, not the control plane's view going.
        const apart = judgeCompute(
            [server("a", 60_000), server("b", 45_000), server("c", 1_000)],
            NOW,
            OBSERVING,
            CALM,
        );
        expect(apart).toMatchObject({ lost: ["a", "b"], massSuspicion: false });
    });

    it("counts a Server suspect from when its session closed, when that came after 30 s of quiet", () => {
        // b's session closed only now, so it turned suspect 15 s after a, which was not mass suspicion.
        const judged = judgeCompute(
            [server("a", 60_000), server("b", 60_000, { sessionClosedAt: NOW }), server("c", 1_000)],
            NOW,
            OBSERVING,
            CALM,
        );
        expect(judged).toMatchObject({ lost: ["a", "b"], massSuspicion: false });
    });

    it("declares nothing within 60 s of a gateway restart, the worker's start, or the end of mass suspicion", () => {
        const servers = [server("a", 50_000), server("b", 1_000)];
        expect(judgeCompute(servers, NOW, OBSERVING, { at: ago(59_000), hold: "GATEWAY_RESTART" })).toMatchObject({
            lost: [],
            hold: "GATEWAY_RESTART",
        });
        expect(judgeCompute(servers, NOW, ago(59_000), { at: ago(59_000), hold: "OBSERVING" })).toMatchObject({
            lost: [],
            hold: "OBSERVING",
        });
        expect(judgeCompute(servers, NOW, OBSERVING, { at: ago(30_000), hold: "MASS_SUSPICION" })).toMatchObject({
            lost: [],
            hold: "MASS_SUSPICION",
            massSuspicion: false,
        });
        expect(judgeCompute(servers, NOW, OBSERVING, { at: ago(60_000), hold: "GATEWAY_RESTART" })).toMatchObject({
            lost: ["a"],
            hold: undefined,
        });
    });

    it("moves nothing off a Server its peers still reach: only the control plane lost it", () => {
        const reached = server("a", 120_000, { peerContactAt: ago(20_000) });
        expect(judgeCompute([reached, server("b", 1_000)], NOW, OBSERVING, CALM)).toMatchObject({
            lost: [],
            partitioned: ["a"],
        });
        // A contact from before it died says nothing: a dead Server's last contact is at least 30 s old once lost.
        const dead = server("a", 46_000, { peerContactAt: ago(31_000) });
        expect(judgeCompute([dead, server("b", 1_000)], NOW, OBSERVING, CALM)).toMatchObject({
            lost: ["a"],
            partitioned: [],
        });
    });
});

describe("hasReturned", () => {
    const back = {
        lostAt: ago(120_000),
        sessionOpen: true,
        heartbeatAt: ago(1_000),
        appliedRevision: "r2",
        desiredRevision: "r2",
        snapshotWanted: false,
    };

    it("is back once heard from, its current document applied and its rows agreeing with its Agent", () => {
        expect(hasReturned(back)).toBe(true);
        expect(hasReturned({ ...back, sessionOpen: false })).toBe(true);
    });

    it("is not back before it applied the document without the Replicas started elsewhere", () => {
        expect(hasReturned({ ...back, appliedRevision: "r1" })).toBe(false);
        expect(hasReturned({ ...back, snapshotWanted: true })).toBe(false);
        expect(hasReturned({ ...back, sessionOpen: false, heartbeatAt: ago(200_000) })).toBe(false);
        expect(hasReturned({ ...back, sessionOpen: false, heartbeatAt: null })).toBe(false);
    });
});

describe("the signals", () => {
    it("takes each Server's latest contact from its peers' renewals, never its own", () => {
        const contacts = latestContacts([
            {
                serverId: "b",
                contacts: [
                    { server: "a", at: ago(20_000).toISOString() },
                    { server: "c", at: null },
                ],
            },
            { serverId: "c", contacts: [{ server: "a", at: ago(5_000).toISOString() }] },
            { serverId: "a", contacts: [{ server: "a", at: NOW.toISOString() }] },
            { serverId: "d", contacts: "not a list" },
        ]);
        expect(contacts).toEqual(new Map([["a", ago(5_000)]]));
    });

    it("dates each handshake by its report's time less its age, keeping the latest", () => {
        const handshakes = latestHandshakes([
            { serverId: "b", reportedAt: ago(30_000), ages: { a: 10, c: null } },
            { serverId: "c", reportedAt: ago(60_000), ages: { a: 100 } },
            { serverId: "d", reportedAt: null, ages: { a: 0 } },
            { serverId: "a", reportedAt: NOW, ages: { a: 0 } },
        ]);
        expect(handshakes).toEqual(new Map([["a", ago(40_000)]]));
    });

    it("declares a Server lost only when no session, no handshake within 4 minutes and the outside probe agree", () => {
        const gone = lossSignals({ sessionOpen: false, handshakeAt: ago(240_000) }, false, NOW);
        expect(gone).toEqual({ noSession: true, noHandshake: true, outsideProbeFails: true });
        expect(declaredLost(gone)).toBe(true);
        expect(declaredLost(lossSignals({ sessionOpen: false, handshakeAt: ago(239_000) }, false, NOW))).toBe(false);
        expect(declaredLost(lossSignals({ sessionOpen: false, handshakeAt: undefined }, true, NOW))).toBe(false);
        expect(declaredLost(lossSignals({ sessionOpen: false, handshakeAt: undefined }, undefined, NOW))).toBe(false);
        expect(declaredLost(lossSignals({ sessionOpen: true, handshakeAt: undefined }, false, NOW))).toBe(false);
    });
});
