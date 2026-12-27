import { LEAVING_SERVER_STATUSES } from "@/shared/model/compute-management.model";
import { isDatabaseServer, runsWorkloads } from "@/shared/model/server-info.model";
import { type ServerReasonKey, serverReasonSays, serverReasonWords } from "./replica-words.utils";

/**
 * One that fits nowhere gets room by moving smaller stateless Replicas elsewhere, and only then by stopping Replicas of
 * a lower priority class. Pure: `placement.service.ts` runs it under the Compute's advisory lock.
 */

/** Production before previews before builds. */
const PRIORITIES = ["PRODUCTION", "PREVIEW", "BUILD"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const environmentPriority = (environmentType: string) =>
    environmentType === "PREVIEW" ? ("PREVIEW" as const) : ("PRODUCTION" as const);

export type Spread = "STANDARD" | "PREFER_SPREADING" | "REQUIRE_SPREADING";

type Claim = { cpuMillis: number; memoryBytes: number };

export interface PlacementServer {
    id: string;
    name: string;
    /** `ComputeNode.roles`: Apps run on Servers with "general", databases on those with "database". */
    roles: readonly string[];
    /** `ComputeNode.status`: only ACTIVE Servers take Replicas. */
    status: string;
    connected: boolean;
    schedulable: boolean;
    /** Its open session's capabilities: Replicas need `workloads`. */
    capabilities: readonly string[];
    /** From its hello's facts; unknown before its first session. */
    cpuMillis: number | null;
    memoryBytes: number | null;
    /** The bytes its volume filesystem can still give new images (volume.service.ts); null before its first report. */
    volumeRoomBytes: number | null;
}

/** The Servers holding a Deployment's sealed variables, the only ones that can run it, and why the others don't. */
export type Sealed = { servers: ReadonlySet<string>; error: string | null };

export interface PlacedReplica {
    id: string;
    appId: string;
    serverId: string;
    claim: Claim;
    /** What it used lately; unset before its first minute, and for a sidecar. */
    memoryUsedBytes?: number;
    priority: Priority;
    movable: boolean;
    /** Its App keeps the client's address on a public port, so it moves only to another entrance. */
    entrance?: boolean;
    sealed?: Sealed;
    /** Its App's setting; unset spreads, as the default does. */
    spread?: Spread;
    /** It needs a Server with the Databases role. */
    database?: boolean;
}

export interface ReplicaRequest {
    appId: string;
    claim: Claim;
    /** What each Replica of its App used lately; unset for an App that never ran. */
    memoryUsedBytes?: number;
    spread: Spread;
    priority: Priority;
    /** The Server its Volumes live on: a volume App runs only there. `NO_VOLUME_SERVER` when that Server is gone. */
    volumeServerId?: string | null;
    /** Only an entrance running a Replica answers on a port that keeps the client's address. */
    entrance?: boolean;
    /** Runs on Servers with the Databases role, those without Apps first; an App on those with the Apps role. */
    database?: boolean;
    /** The Server a person chose for a new database, null for Automatic. */
    chosenServerId?: string | null;
    newVolumeBytes?: number;
    /** Its App runs already, so a Server short of memory in use still takes it while its reservation fits. */
    running?: boolean;
    /** Unset before its Deployment is sealed, when any Server will do. */
    sealed?: Sealed;
}

/** A volume App whose Volumes' Server was removed: no Server holds them, so none takes its Replicas. */
export const NO_VOLUME_SERVER = "";

/** One Replica started on `to` before it stops on `from`. */
export type Move = { replicaId: string; from: string; to: string };

/** The first that applies counts. */
type ServerReason = Extract<
    ServerReasonKey,
    | "BUILD_SERVER"
    | "NO_APPS_ROLE"
    | "NO_DATABASES_ROLE"
    | "NOT_CHOSEN"
    | "UNREACHABLE"
    | "LEAVING"
    | "CLOSED"
    | "NOT_READY"
    | "VOLUME_ELSEWHERE"
    | "UNSEALED"
    | "NOT_ENTRANCE"
    | "VOLUME_ROOM"
    | "SPREAD"
    | "MEMORY"
    | "CPU"
    | "MEMORY_SIZE"
    | "CPU_SIZE"
>;

type Placement =
    | { serverId: string; moves: Move[]; stops: string[] }
    | { refused: { reasons: Partial<Record<ServerReason, number>>; detail: string; waits: boolean } };

export const MEMORY_FLOOR_BYTES = 64 * 1024 * 1024;
const MEGABYTE = 1_000_000;

/** The App's settings are in MB (10^6 bytes) and millicores. */
export function claimOf(app: {
    cpuReservation: number | null;
    cpuLimit: number | null;
    memoryReservation: number | null;
    memoryLimit: number | null;
}): Claim {
    const memory = app.memoryReservation
        ? app.memoryReservation * MEGABYTE
        : Math.max((app.memoryLimit ?? 0) * MEGABYTE, MEMORY_FLOOR_BYTES);
    return { cpuMillis: app.cpuReservation ?? app.cpuLimit ?? 0, memoryBytes: memory };
}

function roleReason({ roles }: PlacementServer, database: boolean): ServerReason | undefined {
    if (roles.includes(database ? "database" : "general")) return undefined;
    if (roles.includes("build")) return "BUILD_SERVER";
    return database ? "NO_DATABASES_ROLE" : "NO_APPS_ROLE";
}

function closedReason(server: PlacementServer, database = false): ServerReason | undefined {
    return roleReason(server, database) ?? unavailableReason(server);
}

/** Whatever it runs. */
function unavailableReason(server: PlacementServer): ServerReason | undefined {
    if (LEAVING_SERVER_STATUSES.includes(server.status)) return "LEAVING";
    if (server.status !== "ACTIVE" || !server.connected) return "UNREACHABLE";
    if (!server.schedulable) return "CLOSED";
    if (!server.capabilities.includes("workloads") || server.cpuMillis === null || server.memoryBytes === null)
        return "NOT_READY";
    return undefined;
}

/** A Server for Apps or databases that takes nothing now and may again, as while it restarts. */
export function isClosedForNow(server: PlacementServer): boolean {
    const reason = runsWorkloads(server.roles) ? unavailableReason(server) : undefined;
    return reason === "UNREACHABLE" || reason === "CLOSED" || reason === "NOT_READY";
}

function eligible(request: ReplicaRequest, server: PlacementServer): ServerReason | undefined {
    const pinned = request.volumeServerId ?? null;
    if (pinned === null && request.chosenServerId && request.chosenServerId !== server.id) return "NOT_CHOSEN";
    const closed = closedReason(server, request.database);
    if (closed) return closed;
    if (pinned !== null && pinned !== server.id) return "VOLUME_ELSEWHERE";
    if (request.sealed && !request.sealed.servers.has(server.id)) return "UNSEALED";
    const needs = request.newVolumeBytes ?? 0;
    if (needs > 0 && (server.volumeRoomBytes ?? 0) < needs) return "VOLUME_ROOM";
    if (request.entrance && !server.roles.includes("ingress")) return "NOT_ENTRANCE";
    return undefined;
}

export function pinnedTo(request: ReplicaRequest, serverId: string): ReplicaRequest {
    return request.newVolumeBytes ? { ...request, volumeServerId: serverId, newVolumeBytes: 0 } : request;
}

/**
 * REAL holds what a Replica uses past its reservation and keeps memory for the Server's own software: what a new App is
 * placed by. RESERVED is what the Apps asked for: an App that runs is never refused for what others use past theirs.
 */
type Basis = "REAL" | "RESERVED";

/** Linux, Tailscale and Fastploy OS (its Agent, containerd and proxy) use 0.5 to 0.8 GB on Servers of 8 and 16 GB. */
const SYSTEM_MEMORY_BYTES = 400 * MEGABYTE;
const SYSTEM_MEMORY_SHARE = 0.05;

function memoryOf({ memoryBytes }: PlacementServer, basis: Basis) {
    if (memoryBytes === null || basis === "RESERVED") return memoryBytes ?? 0;
    return Math.max(memoryBytes * (1 - SYSTEM_MEMORY_SHARE) - SYSTEM_MEMORY_BYTES, 0);
}

const heldBy = ({ claim, memoryUsedBytes = 0 }: Pick<PlacedReplica, "claim" | "memoryUsedBytes">): Claim => ({
    ...claim,
    memoryBytes: Math.max(claim.memoryBytes, memoryUsedBytes),
});

type Usage = { basis: Basis; claims: Map<string, Claim> };

function usage(replicas: readonly PlacedReplica[], basis: Basis): Usage {
    const claims = new Map<string, Claim>();
    for (const replica of replicas) {
        const claim = basis === "REAL" ? heldBy(replica) : replica.claim;
        const before = claims.get(replica.serverId) ?? { cpuMillis: 0, memoryBytes: 0 };
        claims.set(replica.serverId, {
            cpuMillis: before.cpuMillis + claim.cpuMillis,
            memoryBytes: before.memoryBytes + claim.memoryBytes,
        });
    }
    return { basis, claims };
}

function freeOn(server: PlacementServer, { basis, claims }: Usage): Claim {
    const claimed = claims.get(server.id) ?? { cpuMillis: 0, memoryBytes: 0 };
    return {
        cpuMillis: (server.cpuMillis ?? 0) - claimed.cpuMillis,
        memoryBytes: memoryOf(server, basis) - claimed.memoryBytes,
    };
}

function shortOf(claim: Claim, free: Claim): ServerReason | undefined {
    if (claim.memoryBytes > free.memoryBytes) return "MEMORY";
    if (claim.cpuMillis > free.cpuMillis) return "CPU";
    return undefined;
}

/** Past a Server's whole size no move or stop makes room there; only a smaller reservation or Server does. */
function roomReason(claim: Claim, server: PlacementServer, free: Claim, basis: Basis): ServerReason | undefined {
    if (claim.memoryBytes > memoryOf(server, basis)) return "MEMORY_SIZE";
    if (claim.cpuMillis > (server.cpuMillis ?? 0)) return "CPU_SIZE";
    return shortOf(claim, free);
}

function countsOf(appId: string, replicas: readonly PlacedReplica[]) {
    const counts = new Map<string, number>();
    for (const replica of replicas) {
        if (replica.appId === appId) counts.set(replica.serverId, (counts.get(replica.serverId) ?? 0) + 1);
    }
    return counts;
}

/** A Server with no CPU to give scores on memory alone. */
function freeScore(server: PlacementServer, free: Claim, claim: Claim) {
    const memory = (free.memoryBytes - claim.memoryBytes) / (server.memoryBytes || 1);
    const cpu = server.cpuMillis ? (free.cpuMillis - claim.cpuMillis) / server.cpuMillis : memory;
    return (cpu + memory) / 2;
}

type Candidate = { server: PlacementServer; count: number; score: number; dedicated: boolean };

/** By name and ID last, so the order never changes. */
function byPreference(spread: Spread) {
    return (a: Candidate, b: Candidate) =>
        (spread === "STANDARD" ? 0 : a.count - b.count) ||
        Number(b.dedicated) - Number(a.dedicated) ||
        b.score - a.score ||
        a.server.name.localeCompare(b.server.name) ||
        a.server.id.localeCompare(b.server.id);
}

function bestFit(
    request: ReplicaRequest,
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
    basis: Basis,
) {
    const claim = basis === "REAL" ? heldBy(request) : request.claim;
    const used = usage(replicas, basis);
    const counts = countsOf(request.appId, replicas);
    const open = servers.filter((server) => !eligible(request, server));
    // REQUIRE_SPREADING allows a skew of 1: no Server runs more than one Replica above the emptiest open one.
    const fewest = Math.min(...open.map((server) => counts.get(server.id) ?? 0));
    const reasons = new Map<string, ServerReason>();
    const candidates: Candidate[] = [];
    for (const server of servers) {
        const count = counts.get(server.id) ?? 0;
        const free = freeOn(server, used);
        const reason =
            eligible(request, server) ??
            (request.spread === "REQUIRE_SPREADING" && count > fewest ? "SPREAD" : undefined) ??
            roomReason(claim, server, free, basis);
        if (reason) reasons.set(server.id, reason);
        else {
            const dedicated = !!request.database && isDatabaseServer(server.roles);
            candidates.push({ server, count, score: freeScore(server, free, claim), dedicated });
        }
    }
    return { best: candidates.sort(byPreference(request.spread))[0]?.server, reasons };
}

type Fit = { reasons: Map<string, ServerReason>; basis: Basis };

/** Each move is placed as an App without a spread setting would be, only where its memory in use fits. */
function roomByMoving(
    request: ReplicaRequest,
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
    { reasons, basis }: Fit,
) {
    const short = servers.filter((server) => ["MEMORY", "CPU"].includes(reasons.get(server.id) ?? ""));
    for (const target of short) {
        const smaller = replicas
            .filter((replica) => replica.serverId === target.id && replica.movable && replica.appId !== request.appId)
            .filter((replica) => isSmaller(replica.claim, request.claim))
            .sort((a, b) => b.claim.memoryBytes - a.claim.memoryBytes || a.id.localeCompare(b.id));
        const moves = movesFor(request, target, servers, replicas, smaller, basis);
        if (moves) return { serverId: target.id, moves, stops: [] };
    }
    return undefined;
}

const isSmaller = (claim: Claim, than: Claim) =>
    claim.memoryBytes <= than.memoryBytes && claim.cpuMillis <= than.cpuMillis;

function movesFor(
    request: ReplicaRequest,
    target: PlacementServer,
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
    candidates: readonly PlacedReplica[],
    basis: Basis,
) {
    let state = [...replicas];
    const moves: Move[] = [];
    const others = servers.filter((server) => server.id !== target.id);
    for (const replica of candidates) {
        if (!shortOf(request.claim, freeOn(target, usage(state, basis)))) break;
        const rest = state.filter(({ id }) => id !== replica.id);
        const { best } = bestFit(movedRequest(replica), others, rest, "REAL");
        if (!best) continue;
        moves.push({ replicaId: replica.id, from: target.id, to: best.id });
        state = [...rest, { ...replica, serverId: best.id }];
    }
    return shortOf(request.claim, freeOn(target, usage(state, basis))) ? undefined : moves;
}

const movedRequest = (replica: PlacedReplica): ReplicaRequest => ({
    appId: replica.appId,
    claim: replica.claim,
    memoryUsedBytes: replica.memoryUsedBytes,
    spread: "STANDARD",
    priority: replica.priority,
    entrance: replica.entrance,
    sealed: replica.sealed,
    database: replica.database,
});

/** The lowest class and the largest first, on the Server where the fewest stop. They come back once capacity frees. */
function roomByStopping(
    request: ReplicaRequest,
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
    { reasons, basis }: Fit,
) {
    const rank = (priority: Priority) => PRIORITIES.indexOf(priority);
    const options = servers
        .filter((server) => ["MEMORY", "CPU"].includes(reasons.get(server.id) ?? ""))
        .flatMap((server) => {
            const lower = replicas
                .filter((replica) => replica.serverId === server.id && rank(replica.priority) > rank(request.priority))
                .sort((a, b) => rank(b.priority) - rank(a.priority) || b.claim.memoryBytes - a.claim.memoryBytes);
            const stops = stopsFor(request, server, replicas, lower, basis);
            return stops ? [{ serverId: server.id, moves: [], stops }] : [];
        });
    return options.sort((a, b) => a.stops.length - b.stops.length)[0];
}

function stopsFor(
    request: ReplicaRequest,
    server: PlacementServer,
    replicas: readonly PlacedReplica[],
    lower: readonly PlacedReplica[],
    basis: Basis,
) {
    const stopped = new Set<string>();
    for (const replica of [undefined, ...lower]) {
        if (replica) stopped.add(replica.id);
        const free = freeOn(
            server,
            usage(
                replicas.filter(({ id }) => !stopped.has(id)),
                basis,
            ),
        );
        if (!shortOf(request.claim, free)) return [...stopped];
    }
    return undefined;
}

function refusal(request: ReplicaRequest, reasons: Map<string, ServerReason>, servers: readonly PlacementServer[]) {
    const counts: Partial<Record<ServerReason, number>> = {};
    const names: Partial<Record<ServerReason, string[]>> = {};
    for (const server of servers) {
        const reason = reasons.get(server.id);
        if (!reason) continue;
        counts[reason] = (counts[reason] ?? 0) + 1;
        names[reason] = [...(names[reason] ?? []), server.name];
    }
    const { detail, waits } = serverReasonWords(names, {
        ...request.claim,
        newVolumeBytes: request.newVolumeBytes,
        sealError: request.sealed?.error,
    });
    return { refused: { reasons: counts, detail, waits } };
}

export function place(
    request: ReplicaRequest,
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
): Placement {
    // Making room tries Servers in turn, so they are taken by name and ID for the same answer in any order.
    const ordered = [...servers].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const fits = (request.running ? (["REAL", "RESERVED"] as const) : (["REAL"] as const)).map((basis) => ({
        basis,
        ...bestFit(request, ordered, replicas, basis),
    }));
    const best = fits.find((fit) => fit.best)?.best;
    if (best) return { serverId: best.id, moves: [], stops: [] };
    const fit = fits.at(-1) as Fit;
    return (
        roomByMoving(request, ordered, replicas, fit) ??
        roomByStopping(request, ordered, replicas, fit) ??
        refusal(request, fit.reasons, ordered)
    );
}

export type DatabaseServerChoice = {
    id: string;
    name: string;
    /** Databases have it to themselves. */
    dedicated: boolean;
    freeCpuMillis: number;
    freeMemoryBytes: number;
    freeVolumeBytes: number;
    /** Why it cannot take the database now, null when it can. */
    refusal: string | null;
};

/** The Servers a new database may be placed on, and the one Automatic takes now. Others run no databases. */
export function databaseServerChoices(
    request: ReplicaRequest,
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
): { automaticId: string | null; servers: DatabaseServerChoice[] } {
    const { best, reasons } = bestFit({ ...request, database: true, chosenServerId: null }, servers, replicas, "REAL");
    const used = usage(replicas, "REAL");
    const choices = servers
        .filter(({ roles }) => roles.includes("database"))
        .map((server) => {
            const free = freeOn(server, used);
            const reason = reasons.get(server.id);
            return {
                id: server.id,
                name: server.name,
                dedicated: isDatabaseServer(server.roles),
                freeCpuMillis: Math.max(free.cpuMillis, 0),
                freeMemoryBytes: Math.max(free.memoryBytes, 0),
                freeVolumeBytes: Math.max(server.volumeRoomBytes ?? 0, 0),
                refusal: reason ? serverReasonSays(server.name, reason) : null,
            };
        });
    return {
        automaticId: best?.id ?? null,
        servers: choices.sort(
            (a, b) =>
                Number(b.dedicated) - Number(a.dedicated) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
        ),
    };
}

/** A deploy whose Replicas do not all fit is refused before it starts. */
export function placeAll(
    requests: readonly ReplicaRequest[],
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
    newId: (index: number) => string,
) {
    let state = [...replicas];
    const placed: { id: string; placement: Extract<Placement, { serverId: string }> }[] = [];
    let pinned: string | undefined;
    for (const [index, each] of requests.entries()) {
        const request = pinned ? pinnedTo(each, pinned) : each;
        const placement = place(request, servers, state);
        if ("refused" in placement) return placement;
        const id = newId(index);
        if (request.newVolumeBytes) pinned = placement.serverId;
        state = applied(state, placement);
        state.push({
            id,
            appId: request.appId,
            serverId: placement.serverId,
            claim: request.claim,
            priority: request.priority,
            movable: false,
            entrance: request.entrance,
        });
        placed.push({ id, placement });
    }
    return { placed };
}

function applied(replicas: readonly PlacedReplica[], { moves, stops }: { moves: Move[]; stops: string[] }) {
    const to = new Map(moves.map(({ replicaId, to }) => [replicaId, to]));
    return replicas
        .filter(({ id }) => !stops.includes(id))
        .map((replica) => ({ ...replica, serverId: to.get(replica.id) ?? replica.serverId }));
}

/** The Replicas on it reserve more than it has, as while one of them moves away to make room. */
export function isOverbooked(
    serverId: string,
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
): boolean {
    const server = servers.find(({ id }) => id === serverId);
    return !!server && !!shortOf({ cpuMillis: 0, memoryBytes: 0 }, freeOn(server, usage(replicas, "RESERVED")));
}

/**
 * The caller starts the Replica there before it stops the old one, and asks again after. An App whose setting is
 * "Standard" asked for no spread, so it stays as it was placed.
 */
export function rebalanceMove(
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
): Move | undefined {
    const apps = Map.groupBy(
        replicas.filter(({ movable, spread }) => movable && spread !== "STANDARD"),
        ({ appId }) => appId,
    );
    for (const [appId, own] of [...apps].sort(([a], [b]) => a.localeCompare(b))) {
        if (own.length < 2) continue;
        const move = evenOut(appId, own, servers, replicas);
        if (move) return move;
    }
    return evenLoad(
        [...apps.values()].flatMap((own) => (own.length === 1 ? own : [])),
        servers,
        replicas,
    );
}

/** Two Servers this far apart in what they have free are uneven; closer, moving an App is not worth its restart. */
const UNEVEN_SHARE = 0.25;
const NOTHING: Claim = { cpuMillis: 0, memoryBytes: 0 };

/**
 * The largest App of one Replica that brings the fullest Server and another closer, so a Server added later takes its
 * share. It ends with the Server it went to still the freer one, so no App ever moves back.
 */
function evenLoad(
    singles: readonly PlacedReplica[],
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
): Move | undefined {
    const free = (server: PlacementServer, placed: readonly PlacedReplica[]) =>
        freeScore(server, freeOn(server, usage(placed, "REAL")), NOTHING);
    const open = servers.filter((server) => !closedReason(server));
    const fullest = open.toSorted((a, b) => free(a, replicas) - free(b, replicas) || a.id.localeCompare(b.id))[0];
    if (!fullest) return undefined;
    for (const replica of singles.toSorted(byImportance)) {
        if (replica.serverId !== fullest.id) continue;
        const rest = replicas.filter(({ id }) => id !== replica.id);
        const { best } = bestFit(movedRequest(replica), servers, rest, "REAL");
        if (!best || free(best, replicas) - free(fullest, replicas) < UNEVEN_SHARE) continue;
        if (free(best, [...rest, { ...replica, serverId: best.id }]) < free(fullest, rest)) continue;
        return { replicaId: replica.id, from: fullest.id, to: best.id };
    }
    return undefined;
}

function evenOut(
    appId: string,
    own: readonly PlacedReplica[],
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
): Move | undefined {
    const counts = countsOf(appId, own);
    const fullest = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0];
    const replica = own.find(({ serverId }) => serverId === fullest?.[0]);
    if (!fullest || !replica) return undefined;
    const rest = replicas.filter(({ id }) => id !== replica.id);
    const { best } = bestFit({ ...movedRequest(replica), spread: "PREFER_SPREADING" }, servers, rest, "REAL");
    if (!best || (counts.get(best.id) ?? 0) > fullest[1] - 2) return undefined;
    return { replicaId: replica.id, from: fullest[0], to: best.id };
}

/** Whose task it is: a person's command runs where its App or database may, Fastploy's own work on either's Servers. */
export type TaskOwner = "APP" | "DATABASE" | "FASTPLOY";

function takesTasksOf(owner: TaskOwner, { roles }: PlacementServer) {
    if (owner === "FASTPLOY") return runsWorkloads(roles);
    return roles.includes(owner === "DATABASE" ? "database" : "general");
}

/** The Servers that can run a task, the best first. A task reserves nothing: it runs within the Server's slack. */
export function taskServers(
    appId: string,
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
    sealedOn: ReadonlySet<string>,
    owner: TaskOwner,
): PlacementServer[] {
    const open = servers.filter(
        (server) =>
            takesTasksOf(owner, server) &&
            !unavailableReason(server) &&
            server.capabilities.includes("tasks") &&
            sealedOn.has(server.id),
    );
    const runsApp = (server: PlacementServer) =>
        replicas.some((replica) => replica.serverId === server.id && replica.appId === appId) ? 0 : 1;
    const load = (server: PlacementServer) => replicas.filter((replica) => replica.serverId === server.id).length;
    return open.toSorted((a, b) => runsApp(a) - runsApp(b) || load(a) - load(b) || (a.id < b.id ? -1 : 1));
}

export type Leaving = { all: ReadonlySet<string>; entrance: ReadonlySet<string> };

export type Stuck = { replicaId: string; appId: string; pinned: boolean; detail: string };

const mustLeave = (replica: PlacedReplica, leaving: Leaving) =>
    leaving.all.has(replica.serverId) || (!!replica.entrance && leaving.entrance.has(replica.serverId));

/** Production first, then the largest, so what is left to stop or to wait is what matters least. */
const byImportance = (a: PlacedReplica, b: PlacedReplica) =>
    PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) ||
    heldBy(b).memoryBytes - heldBy(a).memoryBytes ||
    a.id.localeCompare(b.id);

/**
 * Each leaving Replica goes where it fits, else where moving smaller Replicas or stopping lower ones makes room: `room`
 * holds those. A volume App or a database keeps its data where it runs, so it is stuck there.
 */
export function relocations(
    replicas: readonly PlacedReplica[],
    leaving: Leaving,
    servers: readonly PlacementServer[],
    replaced: ReadonlySet<string>,
) {
    // One that leaves, or is on its way already, is not moved a second time to make room.
    const settles = (replica: PlacedReplica) => replaced.has(replica.id) || mustLeave(replica, leaving);
    let state = replicas.map((replica) => (settles(replica) ? { ...replica, movable: false } : replica));
    const moves: Move[] = [];
    const room: { moves: Move[]; stops: string[] } = { moves: [], stops: [] };
    const stuck: Stuck[] = [];
    for (const replica of replicas.toSorted(byImportance)) {
        if (replaced.has(replica.id) || room.stops.includes(replica.id) || !mustLeave(replica, leaving)) continue;
        if (!replica.movable) {
            stuck.push({ replicaId: replica.id, appId: replica.appId, pinned: true, detail: "" });
            continue;
        }
        const others = servers.filter(({ id }) => id !== replica.serverId);
        const rest = state.filter(({ id }) => id !== replica.id);
        const placement = place({ ...movedRequest(replica), running: true }, others, rest);
        if ("refused" in placement) {
            stuck.push({
                replicaId: replica.id,
                appId: replica.appId,
                pinned: false,
                detail: placement.refused.detail,
            });
            continue;
        }
        moves.push({ replicaId: replica.id, from: replica.serverId, to: placement.serverId });
        room.moves.push(...placement.moves);
        room.stops.push(...placement.stops);
        const moved = { ...replica, id: `${replica.id}:moved`, serverId: placement.serverId, movable: false };
        // Neither it nor one that made room for it moves again to make room for the next.
        const settled = new Set(placement.moves.map(({ replicaId }) => replicaId));
        const after = applied(rest, placement).map((each) =>
            settled.has(each.id) ? { ...each, movable: false } : each,
        );
        state = [...after, { ...replica, movable: false }, moved];
    }
    return { moves, room, stuck };
}

/**
 * The Apps that would stop with a Server and find no room on the others, their data back from a Backup or not needed.
 * One that also runs elsewhere keeps serving.
 */
export function withoutRoom(
    serverId: string,
    servers: readonly PlacementServer[],
    replicas: readonly PlacedReplica[],
): string[] {
    const lost = replicas.map((replica) => (replica.serverId === serverId ? { ...replica, movable: true } : replica));
    const others = servers.filter(({ id }) => id !== serverId);
    const { stuck } = relocations(lost, { all: new Set([serverId]), entrance: new Set() }, others, new Set());
    const elsewhere = new Set(
        replicas.filter((replica) => replica.serverId !== serverId).map((replica) => replica.appId),
    );
    return [...new Set(stuck.map(({ appId }) => appId))].filter((appId) => !elsewhere.has(appId));
}
