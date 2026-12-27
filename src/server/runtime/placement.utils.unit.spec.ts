import * as fc from "fast-check";
import {
    claimOf,
    databaseServerChoices,
    isOverbooked,
    MEMORY_FLOOR_BYTES,
    NO_VOLUME_SERVER,
    type PlacedReplica,
    type PlacementServer,
    pinnedTo,
    place,
    placeAll,
    type ReplicaRequest,
    rebalanceMove,
    relocations,
    type TaskOwner,
    taskServers,
    withoutRoom,
} from "./placement.utils";

const GB = 1_000_000_000;

/** `memoryBytes` is what Apps can use: the Server has more, for its own software. */
const server = (
    id: string,
    { memoryBytes = 8 * GB, ...overrides }: Partial<PlacementServer> = {},
): PlacementServer => ({
    id,
    name: id,
    roles: ["general"],
    status: "ACTIVE",
    connected: true,
    schedulable: true,
    capabilities: ["workloads", "proxy"],
    cpuMillis: 4000,
    memoryBytes: memoryBytes && Math.ceil((memoryBytes + 400_000_000) / 0.95),
    volumeRoomBytes: 100 * GB,
    ...overrides,
});

const replica = (id: string, serverId: string, overrides: Partial<PlacedReplica> = {}): PlacedReplica => ({
    id,
    appId: `app-of-${id}`,
    serverId,
    claim: { cpuMillis: 500, memoryBytes: GB },
    priority: "PRODUCTION",
    movable: true,
    ...overrides,
});

const request = (overrides: Partial<ReplicaRequest> = {}): ReplicaRequest => ({
    appId: "web",
    claim: { cpuMillis: 500, memoryBytes: GB },
    spread: "PREFER_SPREADING",
    priority: "PRODUCTION",
    ...overrides,
});

const serverOf = (placement: ReturnType<typeof place>) => ("serverId" in placement ? placement.serverId : undefined);

describe("claimOf", () => {
    it("claims the reservations, else the limits, and at least 64 MiB of memory", () => {
        expect(claimOf({ cpuReservation: 250, cpuLimit: 1000, memoryReservation: 512, memoryLimit: 1024 })).toEqual({
            cpuMillis: 250,
            memoryBytes: 512_000_000,
        });
        expect(claimOf({ cpuReservation: null, cpuLimit: 1000, memoryReservation: null, memoryLimit: 1024 })).toEqual({
            cpuMillis: 1000,
            memoryBytes: 1_024_000_000,
        });
        expect(claimOf({ cpuReservation: null, cpuLimit: null, memoryReservation: null, memoryLimit: null })).toEqual({
            cpuMillis: 0,
            memoryBytes: MEMORY_FLOOR_BYTES,
        });
        expect(
            claimOf({ cpuReservation: null, cpuLimit: null, memoryReservation: null, memoryLimit: 32 }).memoryBytes,
        ).toBe(MEMORY_FLOOR_BYTES);
    });
});

describe("place", () => {
    it("never runs an App on a Build or Web traffic Server, nor on one that is down, closed, old or unknown", () => {
        const servers = [
            server("build", { roles: ["build"] }),
            server("ingress", { roles: ["ingress"] }),
            server("leaving", { status: "DECOMMISSIONING" }),
            server("offline", { connected: false }),
            server("closed", { schedulable: false }),
            server("old-agent", { capabilities: ["proxy"] }),
            server("no-facts", { memoryBytes: null }),
        ];
        const placement = place(request(), servers, []);
        expect(placement).toEqual({
            refused: {
                reasons: { BUILD_SERVER: 1, NO_APPS_ROLE: 1, LEAVING: 1, UNREACHABLE: 1, CLOSED: 1, NOT_READY: 2 },
                detail: "No Server can take a new Replica of this App: Server build is a Build Server, which runs only builds; Server closed is closed to Apps (cordoned); Servers no-facts and old-agent are not ready; Server offline can't be reached; Server leaving is being removed from the Compute; Server ingress runs no Apps. A cordoned Server takes Replicas again once its update or restart is done. Check the Compute's Servers. Choose Keep Server on the Compute's page to stop the removal, or add a Server. Give a Server the Apps role, or add one.",
                waits: true,
            },
        });
        expect(serverOf(place(request(), [...servers, server("apps")], []))).toBe("apps");
    });

    it("refuses with what the App asks when no Server has room, and says so with no Server at all", () => {
        const full = [server("a"), server("b")];
        const taken = [
            replica("a-1", "a", { claim: { cpuMillis: 0, memoryBytes: 7 * GB }, movable: false }),
            replica("b-1", "b", { claim: { cpuMillis: 3_900, memoryBytes: 0 }, movable: false }),
        ];
        expect(place(request({ claim: { cpuMillis: 500, memoryBytes: 2 * GB } }), full, taken)).toMatchObject({
            refused: {
                reasons: { MEMORY: 1, CPU: 1 },
                detail: "No Server can take a new Replica of this App: Server a lacks free memory (the App asks for 2000 MB); Server b lacks free CPU (the App asks for 0.5 CPU). Lower the App's memory or Replicas, or add a Server. Lower the App's CPU or Replicas, or add a Server.",
                waits: false,
            },
        });
        expect(place(request(), [], [])).toEqual({
            refused: {
                reasons: {},
                detail: "No Server can take a new Replica of this App. Add a Server to the Compute.",
                waits: false,
            },
        });
    });

    it("says what the App asks is larger than every Server, and asks for less", () => {
        const small = [
            server("a", { memoryBytes: GB, cpuMillis: 2000 }),
            server("b", { memoryBytes: GB, cpuMillis: 500 }),
        ];
        expect(place(request({ claim: { cpuMillis: 1000, memoryBytes: 2 * GB } }), small, [])).toMatchObject({
            refused: {
                reasons: { MEMORY_SIZE: 2 },
                detail: "No Server can take a new Replica of this App: Servers a and b have less memory than the App asks for (the App asks for 2000 MB). Lower the App's memory in its Scale settings, or add a larger Server.",
                waits: false,
            },
        });
        expect(place(request({ claim: { cpuMillis: 4000, memoryBytes: GB / 2 } }), small, [])).toMatchObject({
            refused: {
                reasons: { CPU_SIZE: 2 },
                detail: "No Server can take a new Replica of this App: Servers a and b have fewer CPUs than the App asks for (the App asks for 4 CPU). Lower the App's CPU in its Scale settings, or add a larger Server.",
            },
        });
    });

    it("pins a volume App to its volume's Server", () => {
        const servers = [server("a"), server("b"), server("c")];
        expect(serverOf(place(request({ volumeServerId: "c" }), servers, []))).toBe("c");
        expect(
            place(request({ volumeServerId: "c" }), servers, [
                replica("big", "c", { claim: { cpuMillis: 0, memoryBytes: 8 * GB }, movable: false }),
            ]),
        ).toMatchObject({
            refused: { reasons: { VOLUME_ELSEWHERE: 2, MEMORY: 1 } },
        });
    });

    it("runs an App whose port keeps the client's address only on Web traffic Servers, and moves it only to one", () => {
        const servers = [server("apps-only"), server("entrance", { roles: ["general", "ingress"] })];
        expect(serverOf(place(request({ entrance: true }), servers, []))).toBe("entrance");
        expect(place(request({ entrance: true }), [server("apps-only")], [])).toEqual({
            refused: {
                reasons: { NOT_ENTRANCE: 1 },
                detail: "No Server can take a new Replica of this App: Server apps-only takes no web traffic, so it can't answer on a port that keeps the client's address. Give an Apps Server the Web traffic role, or stop keeping the client's address on the App's public port.",
                waits: false,
            },
        });
        // Room is made by moving a kept-address Replica only to another entrance, never to the emptier b.
        const tight = [
            server("a", { roles: ["general", "ingress"], memoryBytes: 2 * GB }),
            server("b", { memoryBytes: 4 * GB }),
            server("c", { roles: ["general", "ingress"], memoryBytes: 3 * GB }),
        ];
        const running = [
            replica("udp", "a", { claim: { cpuMillis: 0, memoryBytes: GB }, entrance: true }),
            replica("filler", "c", { claim: { cpuMillis: 0, memoryBytes: 2 * GB }, movable: false }),
        ];
        expect(
            place(request({ claim: { cpuMillis: 0, memoryBytes: 2 * GB }, entrance: true }), tight, running),
        ).toEqual({ serverId: "a", moves: [{ replicaId: "udp", from: "a", to: "c" }], stops: [] });
    });

    it("puts new Volumes only on a Server whose volume filesystem has room for their images", () => {
        const servers = [
            server("a", { volumeRoomBytes: GB }),
            server("b", { volumeRoomBytes: null }),
            server("c", { volumeRoomBytes: 5 * GB }),
        ];
        expect(serverOf(place(request({ newVolumeBytes: 2 * GB }), servers, []))).toBe("c");
        expect(place(request({ newVolumeBytes: 6 * GB }), servers, [])).toEqual({
            refused: {
                reasons: { VOLUME_ROOM: 3 },
                detail: "No Server can take a new Replica of this App: Servers a, b, and c lack room for the App's new Volumes (they take 6000 MB). Choose smaller Volumes, delete unused ones, or add a Server.",
                waits: false,
            },
        });
    });

    it("names three Servers at most for one reason, and counts the rest", () => {
        const servers = ["e", "d", "c", "b", "a"].map((name) => server(name, { connected: false }));
        expect(place(request(), servers, [])).toMatchObject({
            refused: {
                reasons: { UNREACHABLE: 5 },
                detail: "No Server can take a new Replica of this App: Servers a, b, c, and 2 more can't be reached. Check the Compute's Servers.",
            },
        });
    });

    it("refuses everywhere an App whose Volumes' Server is gone", () => {
        expect(place(request({ volumeServerId: NO_VOLUME_SERVER }), [server("a"), server("b")], [])).toMatchObject({
            refused: { reasons: { VOLUME_ELSEWHERE: 2 } },
        });
    });

    it("prefers a Server without a Replica of the App, even a fuller one, then the least allocated, then by name", () => {
        const servers = [server("a"), server("b"), server("c", { memoryBytes: 4 * GB })];
        const running = [
            replica("web-1", "a", { appId: "web" }),
            replica("other", "c", { claim: { cpuMillis: 0, memoryBytes: 2 * GB } }),
        ];
        expect(serverOf(place(request(), servers, running))).toBe("b");
        expect(serverOf(place(request({ spread: "STANDARD" }), servers, running))).toBe("b");
        expect(serverOf(place(request(), [server("b"), server("a")], []))).toBe("a");
        expect(serverOf(place(request(), [server("x", { name: "same" }), server("w", { name: "same" })], []))).toBe(
            "w",
        );
    });

    it("lets a STANDARD App stack its Replicas on the least allocated Server", () => {
        const servers = [server("a", { cpuMillis: 16_000, memoryBytes: 16 * GB }), server("b")];
        const running = [replica("web-1", "a", { appId: "web" })];
        expect(serverOf(place(request({ spread: "STANDARD" }), servers, running))).toBe("a");
        expect(serverOf(place(request({ spread: "PREFER_SPREADING" }), servers, running))).toBe("b");
    });

    it("keeps REQUIRE_SPREADING within one Replica of the emptiest open Server", () => {
        const servers = [server("a"), server("b", { memoryBytes: GB })];
        const running = [replica("web-1", "a", { appId: "web" })];
        expect(
            place(request({ spread: "REQUIRE_SPREADING" }), servers, [
                ...running,
                replica("x", "b", { movable: false }),
            ]),
        ).toMatchObject({
            refused: {
                reasons: { SPREAD: 1, MEMORY: 1 },
                detail: expect.stringContaining(
                    "Each Replica runs on its own Server: add a Server, or lower the App's Replicas.",
                ),
            },
        });
        const even = [...running, replica("web-2", "b", { appId: "web", claim: { cpuMillis: 0, memoryBytes: 0 } })];
        expect(serverOf(place(request({ spread: "REQUIRE_SPREADING" }), [server("a"), server("b")], even))).toBe("b");
    });

    it("makes room by moving smaller movable Replicas of other Apps elsewhere, never a volume App's", () => {
        const servers = [server("a", { memoryBytes: 4 * GB }), server("b", { memoryBytes: 4 * GB })];
        const running = [
            replica("small-1", "a", { claim: { cpuMillis: 0, memoryBytes: GB } }),
            replica("small-2", "a", { claim: { cpuMillis: 0, memoryBytes: GB } }),
            replica("db", "a", { claim: { cpuMillis: 0, memoryBytes: GB }, movable: false }),
            replica("busy", "b", { claim: { cpuMillis: 0, memoryBytes: 2 * GB }, movable: false }),
        ];
        expect(place(request({ claim: { cpuMillis: 0, memoryBytes: 3 * GB } }), servers, running)).toEqual({
            serverId: "a",
            moves: [
                { replicaId: "small-1", from: "a", to: "b" },
                { replicaId: "small-2", from: "a", to: "b" },
            ],
            stops: [],
        });
    });

    it("stops preview Replicas for production only when moving cannot make room, the fewest it can", () => {
        const servers = [server("a", { memoryBytes: 4 * GB })];
        const running = [
            replica("preview-1", "a", { priority: "PREVIEW", claim: { cpuMillis: 0, memoryBytes: GB } }),
            replica("preview-2", "a", { priority: "PREVIEW", claim: { cpuMillis: 0, memoryBytes: 2 * GB } }),
            replica("prod", "a", { claim: { cpuMillis: 0, memoryBytes: GB } }),
        ];
        expect(place(request({ claim: { cpuMillis: 0, memoryBytes: 2 * GB } }), servers, running)).toEqual({
            serverId: "a",
            moves: [],
            stops: ["preview-2"],
        });
        expect(
            place(request({ priority: "PREVIEW", claim: { cpuMillis: 0, memoryBytes: 2 * GB } }), servers, running),
        ).toHaveProperty("refused");
        expect(place(request({ claim: { cpuMillis: 0, memoryBytes: 4 * GB } }), servers, running)).toHaveProperty(
            "refused",
        );
    });
});

describe("a Deployment sealed to some Servers", () => {
    const sealed = (...ids: string[]) => ({ servers: new Set(ids), error: null });

    it("starts only there, and waits while a Server that joined does not hold its variables yet", () => {
        const servers = [server("a"), server("joined")];
        expect(serverOf(place(request({ sealed: sealed("a") }), servers, []))).toBe("a");
        expect(place(request({ sealed: sealed() }), servers, [])).toMatchObject({
            refused: { reasons: { UNSEALED: 2 }, waits: true },
        });
    });

    it("gets no room by moving a Replica to a Server that can't open that Replica's variables", () => {
        const servers = [server("a", { memoryBytes: 4 * GB }), server("joined", { memoryBytes: 2 * GB })];
        const big = request({ claim: { cpuMillis: 500, memoryBytes: 3 * GB }, sealed: sealed("a") });
        const small = (to: ReturnType<typeof sealed>) => [
            replica("small", "a", { claim: { cpuMillis: 500, memoryBytes: 2 * GB }, sealed: to }),
        ];
        expect(place(big, servers, small(sealed("a")))).toHaveProperty("refused");
        expect(place(big, servers, small(sealed("a", "joined")))).toMatchObject({
            serverId: "a",
            moves: [{ replicaId: "small", from: "a", to: "joined" }],
        });
    });
});

describe("placeAll", () => {
    it("keeps every Replica of an App with new Volumes on the Server the first one went to", () => {
        const servers = [server("a"), server("b")];
        const asked = request({ newVolumeBytes: GB, spread: "PREFER_SPREADING" });
        const result = placeAll([asked, asked], servers, [], (index) => `web-${index}`);
        expect("placed" in result && result.placed.map(({ placement }) => placement.serverId)).toEqual(["a", "a"]);
        expect(pinnedTo(asked, "a")).toEqual({ ...asked, volumeServerId: "a", newVolumeBytes: 0 });
        expect(pinnedTo(request(), "a")).toEqual(request());
    });

    it("places each Replica with the ones before it, or refuses the deploy before it starts", () => {
        const servers = [server("a", { memoryBytes: 2 * GB }), server("b", { memoryBytes: 2 * GB })];
        const result = placeAll([request(), request(), request()], servers, [], (index) => `web-${index}`);
        expect(result).toEqual({
            placed: [
                { id: "web-0", placement: { serverId: "a", moves: [], stops: [] } },
                { id: "web-1", placement: { serverId: "b", moves: [], stops: [] } },
                { id: "web-2", placement: { serverId: "a", moves: [], stops: [] } },
            ],
        });
        expect(placeAll([request(), request(), request(), request(), request()], servers, [], String)).toMatchObject({
            refused: { reasons: { MEMORY: 2 } },
        });
    });

    it("counts the moves and stops a placement made for the next one", () => {
        const servers = [server("a", { memoryBytes: 3 * GB })];
        const running = [
            replica("preview", "a", { priority: "PREVIEW", claim: { cpuMillis: 0, memoryBytes: 2 * GB } }),
        ];
        const result = placeAll([request({ claim: { cpuMillis: 0, memoryBytes: 2 * GB } })], servers, running, String);
        expect(result).toEqual({ placed: [{ id: "0", placement: { serverId: "a", moves: [], stops: ["preview"] } }] });
    });
});

describe("memory in use", () => {
    it("counts what a Replica uses past its reservation, and keeps memory for the Server's own software", () => {
        const servers = [server("a"), server("b")];
        const hungry = replica("r1", "a", { memoryUsedBytes: 6 * GB });
        const modest = replica("r2", "b", { claim: { cpuMillis: 500, memoryBytes: 3 * GB }, memoryUsedBytes: GB });
        expect(serverOf(place(request({ spread: "STANDARD" }), servers, [hungry, modest]))).toBe("b");
        expect(place(request({ claim: { cpuMillis: 0, memoryBytes: 3 * GB } }), [server("a")], [hungry])).toMatchObject(
            { refused: { reasons: { MEMORY: 1 } } },
        );
        // 8 GB with nothing on it still runs Linux and Fastploy OS.
        const bare = { ...server("bare"), memoryBytes: 8 * GB };
        expect(place(request({ claim: { cpuMillis: 0, memoryBytes: 8 * GB } }), [bare], [])).toMatchObject({
            refused: { reasons: { MEMORY_SIZE: 1 } },
        });
    });

    it("never refuses a running App for what others use, while its own reservation fits", () => {
        const servers = [server("a")];
        const others = [replica("r1", "a", { memoryUsedBytes: 8 * GB })];
        const again = request({ running: true, memoryUsedBytes: 2 * GB });
        expect(place(again, servers, others)).toEqual({ serverId: "a", moves: [], stops: [] });
        expect(place(request(), servers, others)).toHaveProperty("refused");
    });
});

describe("rebalanceMove", () => {
    it("moves one Replica of a lopsided App to a joined Server, and leaves even, single and volume Apps alone", () => {
        const servers = [server("a"), server("b"), server("joined")];
        const lopsided = [replica("web-1", "a", { appId: "web" }), replica("web-2", "a", { appId: "web" })];
        expect(rebalanceMove(servers, lopsided)).toEqual({ replicaId: "web-1", from: "a", to: "b" });
        const even = [replica("web-1", "a", { appId: "web" }), replica("web-2", "b", { appId: "web" })];
        expect(rebalanceMove(servers, even)).toBeUndefined();
        expect(rebalanceMove(servers, [replica("one", "a", { appId: "single" })])).toBeUndefined();
        const volume = lopsided.map((placed) => ({ ...placed, movable: false }));
        expect(rebalanceMove(servers, volume)).toBeUndefined();
        expect(rebalanceMove([server("a"), server("b", { memoryBytes: 0 })], lopsided)).toBeUndefined();
        const standard = lopsided.map((placed) => ({ ...placed, spread: "STANDARD" as const }));
        expect(rebalanceMove(servers, standard)).toBeUndefined();
    });

    it("ends at a spread that asks for no further move, whatever the Apps and Servers", async () => {
        const apps = fc.array(fc.constantFrom("web", "api", "worker"), { minLength: 2, maxLength: 12 });
        await fc.assert(
            fc.property(apps, (appIds) => {
                const servers = [server("a"), server("b"), server("c", { memoryBytes: 2 * GB })];
                let replicas = appIds.map((appId, index) =>
                    replica(`${appId}-${index}`, "a", { appId, claim: { cpuMillis: 0, memoryBytes: GB / 2 } }),
                );
                const seen = new Set<string>();
                for (let move = rebalanceMove(servers, replicas); move; move = rebalanceMove(servers, replicas)) {
                    const { replicaId, to } = move;
                    expect(seen.has(replicaId)).toBe(false);
                    seen.add(replicaId);
                    replicas = replicas.map((each) => (each.id === replicaId ? { ...each, serverId: to } : each));
                }
            }),
        );
    });

    it("calls a Server overbooked while a Replica that moves away to make room still counts there", () => {
        const large = (id: string) => replica(id, "a", { claim: { cpuMillis: 0, memoryBytes: 5 * GB } });
        expect(isOverbooked("a", [server("a")], [large("one")])).toBe(false);
        expect(isOverbooked("a", [server("a")], [large("one"), large("two")])).toBe(true);
        expect(isOverbooked("gone", [server("a")], [large("one"), large("two")])).toBe(false);
    });

    it("shares Apps of one Replica with a Server that joined, and stops once neither is much fuller", () => {
        const servers = [server("a"), server("b")];
        let replicas = Array.from({ length: 6 }, (_, index) => replica(`r${index}`, "a", { appId: `app-${index}` }));
        const moves = [];
        for (let move = rebalanceMove(servers, replicas); move; move = rebalanceMove(servers, replicas)) {
            const { replicaId, to } = move;
            moves.push(move);
            replicas = replicas.map((each) => (each.id === replicaId ? { ...each, serverId: to } : each));
            expect(moves.length).toBeLessThan(10);
        }
        expect(moves.map(({ from, to }) => [from, to])).toEqual([
            ["a", "b"],
            ["a", "b"],
        ]);
        // One that keeps data, or asked for no spreading, stays.
        const still = [replica("db", "a", { movable: false, claim: { cpuMillis: 3000, memoryBytes: 6 * GB } })];
        expect(rebalanceMove(servers, still)).toBeUndefined();
        const standard = still.map((each) => ({ ...each, movable: true, spread: "STANDARD" as const }));
        expect(rebalanceMove(servers, standard)).toBeUndefined();
    });
});

describe("placement properties", () => {
    const servers = fc.uniqueArray(
        fc.record({
            id: fc.constantFrom("s1", "s2", "s3", "s4", "s5"),
            roles: fc.constantFrom(["general"], ["build"], ["general", "ingress"]),
            schedulable: fc.boolean(),
            cpuMillis: fc.integer({ min: 0, max: 8000 }),
            memoryBytes: fc.integer({ min: 0, max: 16 }).map((gigabytes) => gigabytes * GB),
        }),
        { selector: ({ id }) => id, minLength: 1, maxLength: 5 },
    );
    const requests = fc.array(
        fc.record({
            appId: fc.constantFrom("web", "api", "worker", "preview"),
            claim: fc.record({
                cpuMillis: fc.integer({ min: 0, max: 3000 }),
                memoryBytes: fc.integer({ min: 0, max: 6 }).map((gigabytes) => gigabytes * GB + MEMORY_FLOOR_BYTES),
            }),
            spread: fc.constantFrom("STANDARD", "PREFER_SPREADING", "REQUIRE_SPREADING" as const),
            priority: fc.constantFrom("PRODUCTION", "PREVIEW", "BUILD" as const),
        }),
        { maxLength: 30 },
    );

    /** As concurrent placements serialized by the Compute's lock do. */
    function placeInTurn(compute: PlacementServer[], asked: ReplicaRequest[]) {
        let replicas: PlacedReplica[] = [];
        for (const [index, next] of asked.entries()) {
            const placement = place(next, compute, replicas);
            if ("refused" in placement) continue;
            const moved = new Map(placement.moves.map(({ replicaId, to }) => [replicaId, to]));
            replicas = replicas
                .filter(({ id }) => !placement.stops.includes(id))
                .map((placed) => ({ ...placed, serverId: moved.get(placed.id) ?? placed.serverId }));
            replicas.push({
                id: `r${index}`,
                appId: next.appId,
                serverId: placement.serverId,
                claim: next.claim,
                priority: next.priority,
                movable: true,
            });
        }
        return replicas;
    }

    it("never overbooks a Server, never uses a Build Server or a closed one, under any order of placements", async () => {
        await fc.assert(
            fc.property(servers, requests, (shapes, asked) => {
                const compute = shapes.map((shape) => server(shape.id, shape));
                const replicas = placeInTurn(compute, asked);
                for (const host of compute) {
                    const on = replicas.filter(({ serverId }) => serverId === host.id);
                    if (on.length === 0) continue;
                    expect(host.roles).toContain("general");
                    expect(host.schedulable).toBe(true);
                    expect(on.reduce((sum, { claim }) => sum + claim.memoryBytes, 0)).toBeLessThanOrEqual(
                        host.memoryBytes ?? 0,
                    );
                    expect(on.reduce((sum, { claim }) => sum + claim.cpuMillis, 0)).toBeLessThanOrEqual(
                        host.cpuMillis ?? 0,
                    );
                }
            }),
        );
    });

    it("keeps a REQUIRE_SPREADING App within one Replica between the open Servers it uses", async () => {
        await fc.assert(
            fc.property(fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 5 }), (count, size) => {
                const compute = Array.from({ length: size }, (_, index) =>
                    server(`s${index}`, { cpuMillis: 64_000, memoryBytes: 64 * GB }),
                );
                const replicas = placeInTurn(
                    compute,
                    Array.from({ length: count }, () => request({ spread: "REQUIRE_SPREADING" })),
                );
                const counts = compute.map((host) => replicas.filter(({ serverId }) => serverId === host.id).length);
                expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
                expect(replicas).toHaveLength(count);
            }),
        );
    });

    it("gives the same answer for the same Servers in any order", async () => {
        await fc.assert(
            fc.property(servers, requests, (shapes, asked) => {
                const compute = shapes.map((shape) => server(shape.id, shape));
                const forward = placeInTurn(compute, asked);
                const backward = placeInTurn([...compute].reverse(), asked);
                expect(backward).toEqual(forward);
            }),
        );
    });
});

describe("taskServers", () => {
    const tasks = (id: string, overrides: Partial<PlacementServer> = {}) =>
        server(id, { capabilities: ["workloads", "tasks"], ...overrides });

    it("prefers a Server that runs the App, then the least loaded one, then by ID", () => {
        const servers = [tasks("a"), tasks("b"), tasks("c")];
        const replicas = [
            replica("r1", "a"),
            replica("r2", "a"),
            replica("r3", "c", { appId: "web" }),
            replica("r4", "c"),
            replica("r5", "c"),
        ];
        const all = new Set(["a", "b", "c"]);
        expect(taskServers("web", servers, replicas, all, "APP")[0]?.id).toBe("c");
        expect(taskServers("api", servers, replicas, all, "APP")[0]?.id).toBe("b");
        expect(taskServers("api", [tasks("b"), tasks("a")], [], all, "APP")[0]?.id).toBe("a");
    });

    it("takes only an open Server that runs tasks and holds the Deployment's sealed bundle", () => {
        const servers = [
            tasks("closed", { schedulable: false }),
            tasks("away", { connected: false }),
            server("old"),
            tasks("unsealed"),
            tasks("ok"),
        ];
        const sealed = new Set(["closed", "away", "old", "ok"]);
        expect(taskServers("web", servers, [], sealed, "APP")[0]?.id).toBe("ok");
        expect(taskServers("web", servers.slice(0, 4), [], sealed, "APP")).toEqual([]);
    });

    it("runs a database's task on a Server for databases, an App's on one for Apps and Fastploy's on either", () => {
        const servers = [tasks("apps", { roles: ["general"] }), tasks("data", { roles: ["database"] })];
        const all = new Set(["apps", "data"]);
        const ids = (owner: TaskOwner) => taskServers("web", servers, [], all, owner).map(({ id }) => id);
        expect(ids("APP")).toEqual(["apps"]);
        expect(ids("DATABASE")).toEqual(["data"]);
        expect(ids("FASTPLOY").sort()).toEqual(["apps", "data"]);
    });
});

describe("relocations", () => {
    const none = { all: new Set<string>(), entrance: new Set<string>() };
    const servers = [server("a"), server("b"), server("c", { roles: ["general", "ingress"] })];

    it("moves every Replica off a Server it must leave, to the Server that fits it best", () => {
        const replicas = [replica("r1", "a"), replica("r2", "a"), replica("r3", "b")];
        const { moves, stuck } = relocations(replicas, { ...none, all: new Set(["a"]) }, servers, new Set());
        expect(stuck).toEqual([]);
        expect(moves.map(({ replicaId, from }) => [replicaId, from])).toEqual([
            ["r1", "a"],
            ["r2", "a"],
        ]);
        expect(moves.every(({ to }) => to !== "a")).toBe(true);
        expect(new Set(moves.map(({ to }) => to)).size).toBe(2);
    });

    it("moves only Replicas keeping the client's address off a Server that lost Web traffic, and only to an entrance", () => {
        const replicas = [replica("kept", "a", { entrance: true }), replica("plain", "a")];
        const { moves } = relocations(replicas, { ...none, entrance: new Set(["a"]) }, servers, new Set());
        expect(moves).toEqual([{ replicaId: "kept", from: "a", to: "c" }]);
    });

    it("leaves a Replica whose replacement already starts, and one whose variables no other Server holds yet", () => {
        const sealed = { servers: new Set(["a"]), error: null };
        const replicas = [replica("moving", "a"), replica("sealed", "a", { sealed })];
        const { moves, stuck } = relocations(replicas, { ...none, all: new Set(["a"]) }, servers, new Set(["moving"]));
        expect(moves).toEqual([]);
        expect(stuck).toEqual([
            {
                replicaId: "sealed",
                appId: "app-of-sealed",
                pinned: false,
                detail: "No Server can take a new Replica of this App: Servers b and c don't hold the App's variables yet. Fastploy hands them over by itself and then tries again.",
            },
        ]);
    });

    it("moves a Replica only to a Server its Deployment is sealed to, however full, and says why it is not sealed", () => {
        const sealed = { servers: new Set(["a", "c"]), error: "Zeeli Vault could not be reached." };
        const own = replica("web", "a", { sealed });
        const full = replica("big", "c", { claim: { cpuMillis: 500, memoryBytes: 6 * GB } });
        const leave = { ...none, all: new Set(["a"]) };
        expect(relocations([own, full], leave, servers, new Set()).moves).toEqual([
            { replicaId: "web", from: "a", to: "c" },
        ]);
        const closed = servers.map((each) => (each.id === "c" ? { ...each, schedulable: false } : each));
        expect(relocations([own], leave, closed, new Set()).stuck[0]?.detail).toContain(
            "Server b doesn't hold the App's variables yet. A cordoned Server takes Replicas again once its update or restart is done. Zeeli Vault could not be reached.",
        );
    });

    it("keeps a volume App or a database where its data is, and says why a Replica fits nowhere", () => {
        const replicas = [
            replica("db", "a", { movable: false }),
            replica("big", "a", { claim: { cpuMillis: 500, memoryBytes: 9 * GB } }),
        ];
        const { moves, stuck } = relocations(replicas, { ...none, all: new Set(["a"]) }, servers, new Set());
        expect(moves).toEqual([]);
        expect(stuck.map(({ replicaId, pinned }) => [replicaId, pinned])).toEqual([
            ["big", false],
            ["db", true],
        ]);
        expect(stuck[0]?.detail).toContain("have less memory than the App asks for");
    });

    it("makes room for production on the Servers left: smaller Replicas move, then previews stop", () => {
        const servers = [server("lost"), server("b"), server("c", { memoryBytes: 2 * GB })];
        const lost = replica("web", "lost", { claim: { cpuMillis: 0, memoryBytes: 7 * GB } });
        const leaving = { ...none, all: new Set(["lost"]) };
        const small = replica("small", "b", { claim: { cpuMillis: 0, memoryBytes: 2 * GB } });
        expect(relocations([lost, small], leaving, servers, new Set())).toEqual({
            moves: [{ replicaId: "web", from: "lost", to: "b" }],
            room: { moves: [{ replicaId: "small", from: "b", to: "c" }], stops: [] },
            stuck: [],
        });
        const preview = { ...small, movable: false, priority: "PREVIEW" as const };
        expect(relocations([lost, preview], leaving, servers, new Set())).toMatchObject({
            moves: [{ replicaId: "web", to: "b" }],
            room: { moves: [], stops: ["small"] },
        });
    });

    it("places production before previews when not all fit", () => {
        const servers = [server("lost"), server("b", { memoryBytes: 2 * GB })];
        const claim = { cpuMillis: 0, memoryBytes: 2 * GB };
        const replicas = [
            replica("a-preview", "lost", { claim, priority: "PREVIEW" }),
            replica("web", "lost", { claim }),
        ];
        const { moves, stuck } = relocations(replicas, { ...none, all: new Set(["lost"]) }, servers, new Set());
        expect(moves.map(({ replicaId }) => replicaId)).toEqual(["web"]);
        expect(stuck.map(({ replicaId }) => replicaId)).toEqual(["a-preview"]);
    });
});

describe("a database's Server", () => {
    const apps = server("apps", { roles: ["general"] });
    const both = server("both", { roles: ["general", "database"] });
    const data = server("data", { roles: ["database"] });
    const database = (overrides: Partial<ReplicaRequest> = {}) => request({ database: true, ...overrides });

    it("is one with the Databases role, a Database Server before one that runs Apps too", () => {
        expect(place(database(), [apps, both], [])).toMatchObject({ serverId: "both" });
        expect(place(database(), [apps, both, data], [])).toMatchObject({ serverId: "data" });
        expect(place(database(), [apps], [])).toMatchObject({
            refused: { detail: expect.stringMatching(/runs no databases/) },
        });
        expect(place(request(), [data], [])).toMatchObject({
            refused: { detail: expect.stringMatching(/runs no Apps/) },
        });
    });

    it("is the one chosen, or none", () => {
        expect(place(database({ chosenServerId: "both" }), [both, data], [])).toMatchObject({ serverId: "both" });
        const closed = { ...both, schedulable: false };
        expect(place(database({ chosenServerId: "both" }), [closed, data], [])).toHaveProperty("refused");
    });

    it("is listed with what it has free, Database Servers first, and why it can't take one", () => {
        const { automaticId, servers } = databaseServerChoices(
            database(),
            [apps, both, data, server("away", { roles: ["database"], connected: false })],
            [],
        );
        expect(automaticId).toBe("data");
        expect(servers.map(({ id, dedicated }) => [id, dedicated])).toEqual([
            ["away", true],
            ["data", true],
            ["both", false],
        ]);
        expect(servers.map(({ refusal }) => refusal === null)).toEqual([false, true, true]);
        expect(servers[1]?.freeMemoryBytes).toBeGreaterThan(0);
    });
});

describe("withoutRoom", () => {
    const apps = server("apps", { roles: ["general"] });

    it("names the Apps that fit nowhere else, and none of those that keep a Replica", () => {
        const servers = [apps, server("small", { roles: ["general"], memoryBytes: 2 * GB })];
        const large = { cpuMillis: 100, memoryBytes: 4 * GB };
        const replicas = [
            replica("large", "apps", { claim: large }),
            replica("web-1", "apps", { appId: "web", claim: large }),
            replica("web-2", "small", { appId: "web" }),
            replica("tiny", "apps"),
        ];
        expect(withoutRoom("apps", servers, replicas)).toEqual(["app-of-large"]);
        expect(withoutRoom("small", servers, replicas)).toEqual([]);
    });

    it("counts a database's data as restored, and needs a Server that runs databases", () => {
        const database = replica("db", "data", { movable: false, database: true });
        const data = server("data", { roles: ["database"] });
        expect(withoutRoom("data", [data, apps], [database])).toEqual(["app-of-db"]);
        expect(withoutRoom("data", [data, server("both", { roles: ["general", "database"] })], [database])).toEqual([]);
    });
});
