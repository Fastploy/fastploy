import {
    COPY_TIMEOUT_MS,
    copiesLive,
    copyProgress,
    FINISH_TIMEOUT_MS,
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
    capabilities: ["volume.images", "volume.copy"],
    roomBytes: 100 * GIB,
    spareBytes: 90 * GIB,
    ...patch,
});

const facts = (patch: Partial<MoveFacts> = {}): MoveFacts => ({
    phase: "COPYING",
    live: true,
    attempts: 1,
    now: NOW,
    since: new Date(NOW.getTime() - 60_000),
    held: false,
    sourceLost: false,
    targetLost: false,
    running: 0,
    targetInUse: false,
    copies: [{ sent: null, received: null, error: null }],
    appsStarted: false,
    images: [],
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
        ["an Agent without volume images", server({ capabilities: [] }), /cannot take a Volume yet/],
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

    it("stops the Apps until none runs, then copies what changed since, and fails once they did not stop in time", () => {
        const stopping = { phase: "STOPPING" as const };
        expect(nextMoveStep(facts({ ...stopping, running: 2 }))).toEqual({ kind: "await-stop" });
        expect(nextMoveStep(facts({ ...stopping, running: 0 }))).toEqual({ kind: "finish" });
        const late = new Date(NOW.getTime() - STOP_TIMEOUT_MS - 1);
        expect(nextMoveStep(facts({ ...stopping, running: 1, since: late }))).toMatchObject({
            kind: "fail",
            error: expect.stringMatching(/did not stop within 5 minutes/),
        });
    });

    it("waits for its time, then starts the copy, and starts one again that broke off twice", () => {
        expect(nextMoveStep(facts({ phase: "SCHEDULED", sourceLost: true }))).toEqual({ kind: "wait" });
        expect(nextMoveStep(facts({ attempts: 0 }))).toEqual({ kind: "copy" });
        const broken = [{ sent: null, received: null, error: "interrupted" }];
        for (const attempts of [1, 2])
            expect(nextMoveStep(facts({ attempts, copies: broken }))).toEqual({ kind: "copy" });
        // A full Server stays full.
        const full = [{ sent: null, received: null, error: "a copy while its App runs does not fit: only 1 GB" }];
        expect(nextMoveStep(facts({ copies: full }))).toMatchObject({ kind: "fail" });
        // Its Apps wait for the last copy, so that one starts them again where they were instead.
        expect(nextMoveStep(facts({ phase: "FINISHING", copies: broken }))).toMatchObject({ kind: "fail" });
    });

    it("waits for every copy, then stops the Apps after the first and swaps after the last", () => {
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
        expect(nextMoveStep(facts({ copies: done }))).toEqual({ kind: "stop" });
        expect(nextMoveStep(facts({ copies: done, phase: "FINISHING" }))).toEqual({ kind: "swap" });
    });

    it("stops the Apps once the target has their images, and not at all for one it cannot download", () => {
        const copies = [{ sent: "m1", received: "m1", error: null }];
        const downloaded = { finished: true, error: null };
        const move = (images: MoveFacts["images"]) => nextMoveStep(facts({ copies, images }));
        expect(move([downloaded, { finished: false, error: null }])).toEqual({ kind: "wait" });
        expect(move([downloaded, downloaded])).toEqual({ kind: "stop" });
        // Without a shell, the image has nothing to run there, and is on the target all the same.
        expect(move([{ finished: true, error: 'exec: "sh": executable file not found' }])).toEqual({ kind: "stop" });
        const refused = "the image shop@sha256:1 could not be pulled: 403";
        expect(move([downloaded, { finished: true, error: refused }])).toEqual({
            kind: "fail",
            error: `The other Server could not download an App's image, so the Volume stays where it was. Move it again.\n${refused}`,
        });
    });

    it("fails back to the source on a copy that failed, copies that differ, or a copy past its time", () => {
        expect(
            nextMoveStep(facts({ attempts: 3, copies: [{ sent: null, received: null, error: "interrupted" }] })),
        ).toEqual({
            kind: "fail",
            error: "The copy failed, so the Volume stays where it was. Move it again.\ninterrupted",
        });
        expect(nextMoveStep(facts({ copies: [{ sent: "m1", received: "m2", error: null }] }))).toMatchObject({
            kind: "fail",
            error: expect.stringMatching(/differs from the Volume/),
        });
        const late = new Date(NOW.getTime() - COPY_TIMEOUT_MS - 1);
        expect(nextMoveStep(facts({ since: late }))).toMatchObject({
            kind: "fail",
            error: expect.stringMatching(/within 24 hours/),
        });
        // Its Apps are stopped meanwhile: half an hour, but for a copy they are stopped for from the start.
        const finishing = { phase: "FINISHING" as const, since: new Date(NOW.getTime() - FINISH_TIMEOUT_MS - 1) };
        expect(nextMoveStep(facts(finishing))).toMatchObject({
            kind: "fail",
            error: expect.stringMatching(/within 30 minutes/),
        });
        expect(nextMoveStep(facts({ ...finishing, live: false }))).toEqual({ kind: "wait" });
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

    it("starts the Apps of an adopted move once the target let go of the image, while a move just made waits for none", () => {
        expect(nextMoveStep(facts({ phase: "ADOPTED", targetInUse: true }))).toEqual({ kind: "wait" });
        expect(nextMoveStep(facts({ phase: "ADOPTED" }))).toEqual({ kind: "start" });
        // The App it started mounts the image again.
        expect(nextMoveStep(facts({ phase: "ADOPTED", targetInUse: true, appsStarted: true }))).toEqual({
            kind: "done",
        });
        expect(nextMoveStep(facts({ phase: "MOVED", targetInUse: true }))).toEqual({ kind: "start" });
    });
});

it("copies beside running Apps only while the source has room for what they write meanwhile", () => {
    expect(copiesLive(null)).toBe(true);
    expect(copiesLive({ sizeBytes: 100 * GIB, freeBytes: 6 * GIB })).toBe(true);
    expect(copiesLive({ sizeBytes: 100 * GIB, freeBytes: 5 * GIB })).toBe(false);
});

it("reads a copy's progress from what the images take on each side", () => {
    expect(copyProgress([{ source: 100, target: 40 }, { source: 50, target: 60 }, {}])).toEqual({
        copiedBytes: 90,
        totalBytes: 150,
    });
});

it("reads a Server's wg0 address without its prefix length", () => {
    expect(meshIp("10.192.37.4/24")).toBe("10.192.37.4");
    expect(meshIp("10.192.37.4")).toBe("10.192.37.4");
});
