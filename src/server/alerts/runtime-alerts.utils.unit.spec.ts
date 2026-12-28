import {
    notRunningDetail,
    offlineDetail,
    replicaAlertKinds,
    serverAlert,
    serverHealthDetail,
    stuckOnLostServerDetail,
} from "./runtime-alerts.utils";

const healthy = {
    runtimeHealthy: true,
    firewallWorks: true,
    memoryPressure: false,
    diskPressure: false,
    pidPressure: false,
};
const since = new Date("2026-12-07T10:00:00Z");

describe("serverAlert", () => {
    it("names the Server with its Compute and links to the Server itself", () => {
        const server = { id: "s1", name: "web-1", computeId: "c1", compute: { name: "Prod", organizationId: "o1" } };
        expect(serverAlert(server, "SERVER_OFFLINE", "Gone.")).toEqual({
            organizationId: "o1",
            kind: "SERVER_OFFLINE",
            subjectId: "s1",
            subjectName: "Server web-1 on Compute Prod",
            path: "/compute/c1?server=web-1",
            detail: "Gone.",
            computeId: "c1",
        });
    });

    it("tells a Server and its Compute apart when they share a name", () => {
        const server = {
            id: "s2",
            name: "edge-1",
            computeId: "c1",
            compute: { name: "edge-1", organizationId: "o1" },
        };
        expect(serverAlert(server, "SERVER_OFFLINE", "Gone.").subjectName).toBe("Server edge-1 on Compute edge-1");
    });
});

describe("offlineDetail", () => {
    it("says the Compute's Apps may be down when no other Server is online", () => {
        expect(offlineDetail(since, false)).toMatch(
            /^Fastploy has not heard from this Server since .+\. No other Server of its Compute is connected, so its Apps may be down\.$/,
        );
    });

    it("says Apps keep serving from other Servers, and never that they failed", () => {
        const detail = offlineDetail(null, true);
        expect(detail).toContain("since it was added");
        expect(detail).toContain("keep serving");
        expect(detail).toContain("Unknown");
        expect(detail).not.toMatch(/fail/i);
    });
});

describe("serverHealthDetail", () => {
    it("is undefined for a healthy Server, or one whose runtime health is not known yet", () => {
        expect(serverHealthDetail(healthy)).toBeUndefined();
        expect(serverHealthDetail({ ...healthy, runtimeHealthy: null })).toBeUndefined();
    });

    it("names every problem, the runtime first, without the runtime's own names", () => {
        const detail = serverHealthDetail({
            runtimeHealthy: false,
            firewallWorks: null,
            memoryPressure: true,
            diskPressure: true,
            pidPressure: true,
        });
        expect(detail).toMatch(/^The Server is up and its Agent checks in, but the service that runs Apps/);
        expect(detail).toContain("low on memory");
        expect(detail).toContain("stays low on disk space");
        expect(detail).toContain("too many processes");
        expect(detail).not.toMatch(/containerd|node/i);
    });

    it("names the firewall as why a Server's Apps are down, and only then", () => {
        const detail = serverHealthDetail({ ...healthy, runtimeHealthy: false, firewallWorks: false });
        expect(detail).toMatch(/^This Server's Apps are down because its firewall isn't working/);
        expect(detail).not.toContain("stopped responding");
        // Apps that run go on; the firewall has its own Alert.
        expect(serverHealthDetail({ ...healthy, firewallWorks: false })).toBeUndefined();
    });
});

describe("replicaAlertKinds", () => {
    it("opens the Alert of each kind once, with the first problem's words, and none for a Replica only not ready", () => {
        const kinds = replicaAlertKinds([
            { kind: "CRASH", detail: "It exits with code 1.", terminal: true, crashes: 3 },
            { kind: "CRASH", detail: "Another crash.", terminal: true, crashes: 2 },
            { kind: "OUT_OF_MEMORY", detail: "Out of memory.", terminal: false, crashes: 1 },
            { kind: "IMAGE", detail: "The image can't be downloaded.", terminal: true, crashes: 0 },
            { kind: "NOT_READY", detail: "Not ready.", terminal: false, crashes: 0 },
            { kind: "CANNOT_START", detail: "Can't start.", terminal: true, crashes: 2 },
        ]);
        expect([...kinds]).toEqual([
            ["REPLICA_CRASH_LOOP", "It exits with code 1."],
            ["REPLICA_OUT_OF_MEMORY", "Out of memory."],
            ["IMAGE_PULL_FAILED", "The image can't be downloaded."],
        ]);
    });

    it("needs a second crash in a row before a Replica keeps crashing, as after its Server restarted", () => {
        const crash = { kind: "CRASH" as const, detail: "It exits with code 1.", terminal: false };
        expect(replicaAlertKinds([{ ...crash, crashes: 1 }]).size).toBe(0);
        expect(replicaAlertKinds([{ ...crash, crashes: 0 }]).size).toBe(0);
        expect([
            ...replicaAlertKinds([
                { ...crash, crashes: 1 },
                { ...crash, detail: "Again.", crashes: 2 },
            ]),
        ]).toEqual([["REPLICA_CRASH_LOOP", "Again."]]);
        // Running out of memory once is its own Alert, a crash or not.
        expect([
            ...replicaAlertKinds([{ kind: "OUT_OF_MEMORY", detail: "Out of memory.", terminal: false, crashes: 1 }]),
        ]).toEqual([["REPLICA_OUT_OF_MEMORY", "Out of memory."]]);
    });
});

describe("notRunningDetail", () => {
    it("says no Replica is ready, with the cause or a pointer to the logs", () => {
        expect(notRunningDetail(0, 2, since, "It exits with code 1.")).toMatch(
            /^No Replica has been ready since .+\. It exits with code 1\.$/,
        );
        expect(notRunningDetail(0, 1, since, undefined)).toMatch(/Check the App's logs\.$/);
    });

    it("says the App still serves from the ready ones", () => {
        expect(notRunningDetail(1, 3, since, undefined)).toContain("Only 1 of 3 Replicas have been ready");
        expect(notRunningDetail(1, 3, since, undefined)).toContain("from that one");
        expect(notRunningDetail(2, 3, since, undefined)).toContain("from those");
    });
});

describe("stuckOnLostServerDetail", () => {
    const lost = { app: "db", server: "web-2", lostAt: since };

    it("says data never moves by itself, that the App runs again with its Server, and offers the restore elsewhere", () => {
        expect(stuckOnLostServerDetail({ ...lost, why: "DATA" })).toBe(
            "db keeps its data on web-2, which Fastploy lost at 7 Dec 2026, 10:00 UTC. Fastploy never moves data by itself, as the Server may still be running it. It runs again when web-2 is back. Restore on another Server starts it elsewhere from its latest Backups now.",
        );
    });

    it("says why a Continuous PostgreSQL whose archive lagged was not relocated", () => {
        const note = "Fastploy did not restore it on another Server by itself: its archive lagged.";
        expect(stuckOnLostServerDetail({ ...lost, why: "DATA", note })).toContain(`UTC. ${note} It runs again`);
    });

    it("says where a restore elsewhere starts the App, and not that it runs again with its Server", () => {
        expect(stuckOnLostServerDetail({ ...lost, why: "RESTORING", target: "web-3" })).toBe(
            "db ran on web-2, which Fastploy lost at 7 Dec 2026, 10:00 UTC. Fastploy is restoring it on web-3, where it starts next.",
        );
    });

    it("says why an App that keeps no data started nowhere else", () => {
        const detail = "No Server can take a new Replica of this App. Add a Server to the Compute.";
        expect(stuckOnLostServerDetail({ ...lost, why: "UNPLACED", detail })).toBe(
            `db ran on web-2, which Fastploy lost at 7 Dec 2026, 10:00 UTC, and can't start on another Server yet. ${detail} Fastploy keeps trying, and it runs again when web-2 is back.`,
        );
    });

    it("names the Server that could not confirm the loss of a Cron job's or a database's Server", () => {
        expect(stuckOnLostServerDetail({ ...lost, why: "MEMBER_CONTACTED", workload: "cron job", peer: "web-1" })).toBe(
            "db's cron job stays on web-2, which Fastploy lost at 7 Dec 2026, 10:00 UTC: Fastploy moves it only once every other Server confirms the lost one is gone, and web-1 heard from it more than a minute after it last reported to Fastploy, so it may still be running. It runs again when web-2 is back.",
        );
        expect(stuckOnLostServerDetail({ ...lost, why: "MEMBER_SILENT", workload: "database" })).toContain(
            "another Server has not reported since",
        );
        for (const why of ["NO_TAKEOVER_SET", "DISTURBED", "MEMBER_NOT_WATCHING", "NOBODY_TAKES_IT"] as const) {
            expect(stuckOnLostServerDetail({ ...lost, why, workload: "database", peer: "web-1" })).toMatch(
                /^db's database stays on web-2, .+ It runs again when web-2 is back\.$/,
            );
        }
    });
});
