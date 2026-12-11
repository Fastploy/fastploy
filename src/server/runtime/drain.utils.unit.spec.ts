import { type DrainLeft, drained, drainFailure, drainWords, keptDataWords, volumeTarget } from "./drain.utils";

const nothing: DrainLeft = {
    apps: [],
    keepingData: [],
    stuck: [],
    volumes: 0,
    volumesMoving: 0,
    cronJobs: 0,
    uploading: [],
};

describe("drained", () => {
    it("is done only once no Replica, Volume or Cron job is left on the Server", () => {
        expect(drained(nothing)).toBe(true);
        expect(drained({ ...nothing, apps: ["web"] })).toBe(false);
        expect(drained({ ...nothing, volumes: 1 })).toBe(false);
        expect(drained({ ...nothing, cronJobs: 1 })).toBe(false);
        expect(drained({ ...nothing, volumesMoving: 1 })).toBe(true);
        expect(drained({ ...nothing, uploading: [{ app: "db", until: new Date() }] })).toBe(false);
    });
});

describe("drainWords", () => {
    it("names the cause first, then what still moves", () => {
        expect(
            drainWords({
                apps: ["api", "web", "worker"],
                keepingData: [],
                stuck: [{ app: "worker", detail: "No Server has 2 GB of memory free." }],
                volumes: 2,
                volumesMoving: 1,
                volumeRefusal: "db keeps its data on s1, and it cannot move now: s2 is not connected.",
                cronJobs: 2,
                uploading: [],
            }),
        ).toBe(
            "worker cannot move to another Server: No Server has 2 GB of memory free. db keeps its data on s1, and it cannot move now: s2 is not connected. Starting api and web on other Servers before they stop here. Copying 1 group of Volumes to another Server. Moving 2 Cron jobs to another Server.",
        );
    });

    it("speaks of one App, several groups of Volumes and one Cron job", () => {
        expect(drainWords({ ...nothing, apps: ["web"], volumesMoving: 2, cronJobs: 1 })).toBe(
            "Starting web on other Servers before it stops here. Copying 2 groups of Volumes to another Server. Moving 1 Cron job to another Server.",
        );
    });
});

it("says whose last Backups still upload, and until when", () => {
    const until = (time: string) => new Date(`2026-12-11T${time}Z`);
    expect(drainWords({ ...nothing, uploading: [{ app: "ledger", until: until("01:36:00") }] })).toBe(
        "Uploading the last continuous Backups of ledger from here, until 11 Dec 2026, 01:36 UTC.",
    );
    const uploading = [
        { app: "orders", until: until("01:36:00") },
        { app: "ledger", until: until("01:38:00") },
        { app: "ledger", until: until("01:30:00") },
    ];
    expect(drainWords({ ...nothing, uploading })).toBe(
        "Uploading the last continuous Backups of ledger and orders from here, until 11 Dec 2026, 01:38 UTC.",
    );
});

describe("drainWords of Apps keeping data", () => {
    it("never says an App keeping data starts elsewhere first: it moves with its Volumes", () => {
        expect(drainWords({ ...nothing, apps: ["db", "web"], keepingData: ["db"], volumes: 1, volumesMoving: 1 })).toBe(
            "Starting web on other Servers before it stops here. Copying 1 group of Volumes to another Server.",
        );
        expect(drainWords({ ...nothing, apps: ["db"], keepingData: ["db"], volumes: 1, volumesMoving: 1 })).toBe(
            "Copying 1 group of Volumes to another Server.",
        );
    });
});

describe("drainFailure", () => {
    it("says why, the App that fits nowhere first", () => {
        expect(drainFailure({ ...nothing, apps: ["web"], stuck: [{ app: "web", detail: "No room." }] })).toBe(
            "web could not move to another Server. No room.",
        );
        expect(drainFailure({ ...nothing, volumes: 1, volumeRefusal: "db cannot move." })).toBe("db cannot move.");
        expect(drainFailure({ ...nothing, apps: ["web"] })).toBe(
            "web did not become available on another Server within 10 minutes, so it keeps running here.",
        );
        expect(drainFailure({ ...nothing, apps: ["api", "web"] })).toBe(
            "api and web did not become available on another Server within 10 minutes, so they keep running here.",
        );
        expect(drainFailure({ ...nothing, cronJobs: 1 })).toBe(
            "Cron jobs did not move off this Server within 10 minutes: no other Server can take them.",
        );
    });
});

describe("volumeTarget", () => {
    const target = (id: string, roomBytes: number | null, refusal: string | null = null) => ({
        id,
        name: id,
        roomBytes,
        refusal,
    });

    it("takes the Server with the most room among those that can take the Volumes", () => {
        expect(
            volumeTarget({
                refusal: null,
                targets: [target("a", 10), target("b", 99, "b is not connected."), target("c", 50), target("d", 50)],
            }),
        ).toEqual({ serverId: "c" });
    });

    it("says why none can: the group's reason first, then a Server's", () => {
        expect(volumeTarget({ refusal: "This Volume is already moving.", targets: [target("a", 10)] })).toEqual({
            refusal: "This Volume is already moving.",
        });
        expect(volumeTarget({ refusal: null, targets: [target("a", 10, "a is full.")] })).toEqual({
            refusal: "a is full.",
        });
        expect(volumeTarget({ refusal: null, targets: [] })).toEqual({ refusal: "No other Server can take them." });
    });
});

describe("keptDataWords", () => {
    it("names the Apps keeping data on the Server and the reason", () => {
        expect(keptDataWords(["db"], "s1", "s2 is full.")).toBe(
            "db keeps its data on s1, and it cannot move now: s2 is full.",
        );
        expect(keptDataWords(["api", "db", "web"], "s1", "s2 is full.")).toBe(
            "api, db and web keep their data on s1, and they cannot move now: s2 is full.",
        );
    });
});
