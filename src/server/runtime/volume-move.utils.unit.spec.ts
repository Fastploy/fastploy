import {
    COPY_TIMEOUT_MS,
    type GroupVolume,
    groupRefusal,
    type MoveFacts,
    type MoveTarget,
    meshIp,
    moveGroup,
    nextMoveStep,
    STOP_TIMEOUT_MS,
    sourceRefusal,
    targetRefusal,
} from "./volume-move.utils";

const GIB = 1024 ** 3;
const NEEDS = { imageBytes: 10 * GIB, writtenBytes: 2 * GIB, appTypes: ["APP"] };
const NOW = new Date("2026-12-08T12:00:00Z");

const volume = (id: string, appId: string, patch: Partial<GroupVolume> = {}): GroupVolume => ({
    id,
    appId,
    sharedVolumeId: null,
    containerMountPath: `/${id}`,
    serverId: "server-a",
    state: "READY",
    movingSince: null,
    ...patch,
});

const server = (patch: Partial<MoveTarget> = {}): MoveTarget => ({
    id: "server-b",
    name: "server-b",
    status: "ACTIVE",
    roles: ["general"],
    schedulable: true,
    lostAt: null,
    meshAddress: "10.192.37.5/24",
    capabilities: ["volumes", "volume.images"],
    roomBytes: 100 * GIB,
    spareBytes: 90 * GIB,
    ...patch,
});

const facts = (patch: Partial<MoveFacts> = {}): MoveFacts => ({
    phase: "COPYING",
    now: NOW,
    since: new Date(NOW.getTime() - 60_000),
    held: false,
    sourceLost: false,
    targetLost: false,
    running: 0,
    copies: [{ sent: null, received: null, error: null }],
    appsStarted: false,
    ...patch,
});

describe("the Volumes that move together", () => {
    it("is the Volume alone when only its App keeps it", () => {
        const group = moveGroup("data", [volume("data", "shop"), volume("other", "blog")]);
        expect(group.volumes.map(({ id }) => id)).toEqual(["data"]);
        expect(group.appIds).toEqual(["shop"]);
    });

    it("takes every Volume of its Apps, the Apps attaching any of them, and their Volumes, until none is left", () => {
        const volumes = [
            volume("data", "shop"),
            volume("cache", "shop"),
            volume("cache-of-worker", "worker", { sharedVolumeId: "cache" }),
            volume("queue", "worker"),
            volume("queue-of-reports", "reports", { sharedVolumeId: "queue" }),
            volume("unrelated", "blog"),
        ];
        const group = moveGroup("data", volumes);
        expect(group.volumes.map(({ id }) => id).sort()).toEqual(["cache", "data", "queue"]);
        expect(group.appIds).toEqual(["reports", "shop", "worker"]);
    });

    it("is the same whichever of its Volumes is chosen", () => {
        const volumes = [
            volume("data", "shop"),
            volume("data-of-worker", "worker", { sharedVolumeId: "data" }),
            volume("queue", "worker"),
        ];
        const fromData = moveGroup("data", volumes);
        const fromQueue = moveGroup("queue", volumes);
        expect(fromQueue.appIds).toEqual(fromData.appIds);
        expect(fromQueue.volumes.map(({ id }) => id).sort()).toEqual(fromData.volumes.map(({ id }) => id).sort());
    });
});

describe("a group's refusal", () => {
    it("lets a group of made Volumes on one Server move", () => {
        expect(groupRefusal([volume("a", "shop"), volume("b", "shop")], "server-a")).toBeUndefined();
    });

    it("refuses a group already moving, one not made, one being grown, and one split over two Servers", () => {
        expect(groupRefusal([volume("a", "shop", { movingSince: NOW })], "server-a")).toBe(
            "This Volume is already moving.",
        );
        expect(groupRefusal([volume("a", "shop", { serverId: null })], null)).toMatch(/has not been made on a Server/);
        expect(groupRefusal([volume("a", "shop", { state: "RESIZING" })], "server-a")).toMatch(
            /^\/a is being made or grown/,
        );
        expect(groupRefusal([volume("a", "shop"), volume("b", "shop", { serverId: "server-c" })], "server-a")).toMatch(
            /^\/b is on another Server/,
        );
    });
});

describe("a target's refusal", () => {
    it("lets a connected Apps Server with room take the Volumes", () => {
        expect(targetRefusal(server(), "server-a", NEEDS)).toBeUndefined();
        // A restore on another Server does not know yet what it writes.
        expect(
            targetRefusal(server({ spareBytes: 0 }), "server-a", { imageBytes: 10 * GIB, appTypes: ["APP"] }),
        ).toBeUndefined();
    });

    it.each([
        ["the Server the Volumes are on", server({ id: "server-a" }), /is on server-b already/],
        ["an older Agent", server({ meshAddress: null }), /runs an older Agent/],
        ["a Build Server", server({ roles: ["build"] }), /does not run Apps/],
        ["a Server offline", server({ status: "OFFLINE" }), /is not connected/],
        ["a lost Server", server({ lostAt: NOW }), /is not connected/],
        ["a Server without a session", server({ capabilities: null }), /is not connected/],
        ["a draining Server", server({ schedulable: false }), /takes no new Apps now/],
        ["an Agent without volume images", server({ capabilities: ["volumes"] }), /cannot take a Volume yet/],
        ["a Server that never reported its room", server({ roomBytes: null }), /has not reported its volume space/],
        ["a Server short of room", server({ roomBytes: 5 * GIB }), /has room for 5 GB more of Volumes/],
        ["a full Server", server({ spareBytes: GIB }), /has 1 GB of Volume space to spare, .* of this move take 2 GB/],
    ])("refuses %s", (_case, target, refusal) => {
        expect(targetRefusal(target, "server-a", NEEDS)).toMatch(refusal);
    });
});

it("takes a database only on a Server with the Databases role", () => {
    const needs = { ...NEEDS, appTypes: ["POSTGRES"] };
    expect(targetRefusal(server({ roles: ["general"] }), "server-a", needs)).toMatch(/runs no databases/);
    expect(targetRefusal(server({ roles: ["database"] }), "server-a", needs)).toBeUndefined();
});

describe("the source's refusal", () => {
    it("lets a connected Server with a recent Agent send", () => {
        expect(sourceRefusal(server({ id: "server-a", name: "server-a" }))).toBeUndefined();
    });

    it("lets a Server being removed send, since its removal moves its Volumes off it", () => {
        expect(sourceRefusal(server({ status: "DECOMMISSIONING" }))).toBeUndefined();
    });

    it("refuses an older Agent, a Server not connected, and an Agent that cannot send", () => {
        expect(sourceRefusal(server({ meshAddress: null }))).toMatch(/cannot send a Volume/);
        expect(sourceRefusal(server({ lostAt: NOW }))).toMatch(/is not connected/);
        expect(sourceRefusal(server({ status: "OFFLINE" }))).toMatch(/is not connected/);
        expect(sourceRefusal(server({ capabilities: ["volume.images"] }))).toMatch(/cannot send a Volume yet/);
    });
});

describe("a move's next step", () => {
    it("waits while its Compute is held after a restore of the control plane, whatever else holds", () => {
        expect(nextMoveStep(facts({ held: true, sourceLost: true }))).toEqual({ kind: "wait" });
        expect(nextMoveStep(facts({ held: true, phase: "MOVED" }))).toEqual({ kind: "wait" });
    });

    it("stops the Apps until none runs, then copies, and fails once they did not stop in time", () => {
        const stopping = { phase: "STOPPING" as const };
        expect(nextMoveStep(facts({ ...stopping, running: 2 }))).toEqual({ kind: "stop" });
        expect(nextMoveStep(facts({ ...stopping, running: 0 }))).toEqual({ kind: "copy" });
        const late = new Date(NOW.getTime() - STOP_TIMEOUT_MS - 1);
        expect(nextMoveStep(facts({ ...stopping, running: 1, since: late }))).toMatchObject({
            kind: "fail",
            error: expect.stringMatching(/did not stop within 5 minutes/),
        });
    });

    it("waits for every copy, and swaps once each was received as it was sent", () => {
        expect(nextMoveStep(facts())).toEqual({ kind: "wait" });
        const half = [
            { sent: "m1", received: "m1", error: null },
            { sent: "m2", received: null, error: null },
        ];
        expect(nextMoveStep(facts({ copies: half }))).toEqual({ kind: "wait" });
        const done = [
            { sent: "m1", received: "m1", error: null },
            { sent: "m2", received: "m2", error: null },
        ];
        expect(nextMoveStep(facts({ copies: done }))).toEqual({ kind: "swap" });
    });

    it("fails back to the source on a copy that failed, manifests that differ, or a copy past its time", () => {
        expect(nextMoveStep(facts({ copies: [{ sent: null, received: null, error: "interrupted" }] }))).toEqual({
            kind: "fail",
            error: "The copy failed, so the Volume stays where it was. Move it again.\ninterrupted",
        });
        expect(nextMoveStep(facts({ copies: [{ sent: "m1", received: "m2", error: null }] }))).toMatchObject({
            kind: "fail",
            error: expect.stringMatching(/files differ/),
        });
        const late = new Date(NOW.getTime() - COPY_TIMEOUT_MS - 1);
        expect(nextMoveStep(facts({ since: late }))).toMatchObject({
            kind: "fail",
            error: expect.stringMatching(/within 24 hours/),
        });
    });

    it("fails back to the source when either Server is lost before the swap", () => {
        expect(nextMoveStep(facts({ sourceLost: true }))).toMatchObject({
            kind: "fail",
            error: expect.stringMatching(/The Server the Volume is on stopped responding/),
        });
        expect(nextMoveStep(facts({ phase: "STOPPING", targetLost: true }))).toMatchObject({
            kind: "fail",
            error: expect.stringMatching(/was moving to stopped responding/),
        });
    });

    it("only goes forward after the swap or the failure: it starts the Apps once, then is done", () => {
        expect(nextMoveStep(facts({ phase: "MOVED", sourceLost: true }))).toEqual({ kind: "start" });
        expect(nextMoveStep(facts({ phase: "FAILED" }))).toEqual({ kind: "start" });
        expect(nextMoveStep(facts({ phase: "MOVED", appsStarted: true }))).toEqual({ kind: "done" });
    });
});

it("reads a Server's wg0 address without its prefix length", () => {
    expect(meshIp("10.192.37.4/24")).toBe("10.192.37.4");
    expect(meshIp("10.192.37.4")).toBe("10.192.37.4");
});
