import { createHash } from "node:crypto";
import { PRIVATE_NETWORK_PORT } from "@/shared/utils/private-network.utils";

/**
 * Pure, and imports nothing but `node:crypto`, so the drills run it with plain `node`.
 * Path table, first match wins: LAN when both share a private subnet (proven by a trial), DIRECT when either side is
 * PUBLIC, HUB when both are NAT, RELAY otherwise.
 * A path that changes runs as steps (SWAP, PROBE then MOVE, FORWARD), each on its own revision, so a working path is
 * never dropped for one not yet proven.
 */

export type MeshPath = "LAN" | "DIRECT" | "HUB" | "RELAY";
export type MeshStep = "SWAP" | "PROBE" | "MOVE" | "FORWARD";

export type MeshServer = {
    id: string;
    name: string;
    /** Its wg0 address, as "10.192.37.4/24". */
    meshAddress: string;
    publicKey: string;
    reachability: "PUBLIC" | "NAT" | null;
    /** "ip:port", from the outside probe. */
    publicEndpoint: string | null;
    lan: string[];
    /** Every peer routes it to the Server over wg0, and a hub forwards it as it does the address. */
    containerSubnet: string | null;
    hubCapable: boolean;
};

export type MeshPair = {
    serverAId: string;
    serverBId: string;
    path: MeshPath;
    step: MeshStep | null;
    target: MeshPath | null;
    stepStartedAt: Date | null;
    /** The side swapping now, during a SWAP: one at a time. */
    stepServerId: string | null;
    /** A path younger than the handshake window is not judged dead. */
    pathSince: Date | null;
    lanFailedUntil: Date | null;
    /** LAN trials that failed in a row on the same addresses, and those addresses (`a|b`). */
    lanFailures: number;
    lanFailedAddresses: string | null;
    directFailedUntil: Date | null;
    /** A second sighting a minute later condemns it, a live one clears it. */
    deadSince: Date | null;
};

/** Every pair switches once the next hub forwards them all. */
export type MeshHub = { id: string | null; nextId: string | null; changeStartedAt: Date | null };

type MeshPeer = {
    server: string;
    publicKey: string;
    path: MeshPath;
    endpoint: string | null;
    previousEndpoint: string | null;
    revertAfter: number | null;
    via: string | null;
    probe: boolean;
    allowedIps: string[];
    keepalive: number | null;
};

export type MeshDocument = {
    self: {
        address: string;
        listenPort: number;
        containerSubnet: string | null;
        forward: { from: string; to: string }[];
    };
    peers: MeshPeer[];
};

export type AppliedDocument = {
    createdAt: Date;
    payload: MeshDocument;
    reverted: { server: string; path: string }[];
};

/**
 * Handshake ages are by the Agent's clock and `reportedAt` by the control plane's, so no clock is compared with
 * another.
 */
export type MeshObservation = {
    reportedAt: Date | null;
    /** A peer absent from the report is unknown to this Server, not dead. */
    handshakeAges: Record<string, number | null>;
    applied: AppliedDocument[];
    connectedSince: Date | null;
    appliedSince: Date | null;
};

type MeshPlanInput = {
    servers: MeshServer[];
    pairs: MeshPair[];
    hub?: MeshHub;
    observations: ReadonlyMap<string, MeshObservation>;
    now: Date;
};

export type PlannedDocument = { revision: string; payload: MeshDocument };

const MESH_KEEPALIVE_SECONDS = 25;
const SWAP_REVERT_SECONDS = 15;
const MOVE_REVERT_SECONDS = 30;
/** A probe whose handshakes do not come within this long fails. */
export const PROBE_TIMEOUT_MS = 2 * 60_000;
/** A step a side never applies within this long fails. */
export const STEP_TIMEOUT_MS = 10 * 60_000;
/** How long a reverted path stays out of the table; a LAN's second failure keeps it out four times as long. */
export const FAILED_PATH_MS = 60 * 60_000;
/** A peer whose last handshake is younger than this is healthy. */
const HANDSHAKE_FRESH_SECONDS = 180;
/** A mesh report younger than this says how a Server's peers are now. */
const REPORT_FRESH_MS = 3 * 60_000;
/** A Server's report speaks for its peers once its session and its applied document are this old. */
const SETTLED_MS = 180_000;
/** A path seen dead is condemned by a second sighting at least this much later. */
const DEAD_CONFIRM_MS = 60_000;
/** LAN failures on the same addresses after which LAN waits for an address to change. */
const LAN_GIVE_UP = 3;

const PRIVATE_RANGES = [
    ["10.0.0.0", 8],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
] as const;

function ipv4ToNumber(address: string): number | undefined {
    const parts = address.split(".");
    if (parts.length !== 4) return undefined;
    let value = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return undefined;
        value = value * 256 + Number(part);
    }
    return value;
}

function inRange(address: number, base: string, bits: number) {
    const size = 2 ** (32 - bits);
    const start = ipv4ToNumber(base) ?? -1;
    return Math.floor(address / size) === Math.floor(start / size);
}

function privateSubnet(cidr: string) {
    const [address = "", bitsText = ""] = cidr.split("/");
    const value = ipv4ToNumber(address);
    const bits = Number(bitsText);
    if (value === undefined || !Number.isInteger(bits) || bits < 8 || bits > 30) return undefined;
    if (!PRIVATE_RANGES.some(([base, size]) => inRange(value, base, size))) return undefined;
    const size = 2 ** (32 - bits);
    return { key: `${Math.floor(value / size) * size}/${bits}`, address };
}

function sharedLan(a: MeshServer, b: MeshServer): { a: string; b: string } | undefined {
    const other = new Map(b.lan.flatMap((cidr) => privateSubnet(cidr) ?? []).map((s) => [s.key, s.address]));
    for (const cidr of a.lan) {
        const subnet = privateSubnet(cidr);
        const match = subnet && other.get(subnet.key);
        if (subnet && match && match !== subnet.address) return { a: subnet.address, b: match };
    }
    return undefined;
}

const isPublic = (server: MeshServer) => server.reachability === "PUBLIC" && server.publicEndpoint !== null;
const canBeHub = (server: MeshServer) => isPublic(server) && server.hubCapable;
const failed = (until: Date | null, now: Date) => until !== null && until.getTime() > now.getTime();
const pairKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);

/** So a changed address clears a failure. */
function lanSignature(pair: MeshPair, a: MeshServer, b: MeshServer) {
    const [first, second] = a.id === pair.serverAId ? [a, b] : [b, a];
    const lan = sharedLan(first, second);
    return lan ? `${lan.a}|${lan.b}` : null;
}

function lanBlocked(pair: MeshPair, a: MeshServer, b: MeshServer, now: Date) {
    if (pair.lanFailures === 0 || pair.lanFailedAddresses !== lanSignature(pair, a, b)) return false;
    return pair.lanFailures >= LAN_GIVE_UP || failed(pair.lanFailedUntil, now);
}

type PairContext = { a: MeshServer; b: MeshServer; hub: MeshServer | undefined; now: Date };

/** What a pair uses until a LAN trial proves the shorter path. */
function basePath(pair: MeshPair, { a, b, hub, now }: PairContext): MeshPath {
    if ((isPublic(a) || isPublic(b)) && !failed(pair.directFailedUntil, now)) return "DIRECT";
    if (hub && hub.id !== a.id && hub.id !== b.id) return "HUB";
    return "RELAY";
}

function desiredPath(pair: MeshPair, context: PairContext): MeshPath {
    const { a, b, now } = context;
    if (sharedLan(a, b) && !lanBlocked(pair, a, b, now)) return "LAN";
    return basePath(pair, context);
}

function shookRecently(observation: MeshObservation | undefined, peer: string, now: Date) {
    const age = observation?.handshakeAges[peer];
    return reportFresh(observation, now) && age != null && age < HANDSHAKE_FRESH_SECONDS;
}

function reportFresh(observation: MeshObservation | undefined, now: Date) {
    const at = observation?.reportedAt;
    return at != null && now.getTime() - at.getTime() <= REPORT_FRESH_MS;
}

type Observed = {
    a: MeshServer;
    b: MeshServer;
    hub: MeshServer | undefined;
    observations: ReadonlyMap<string, MeshObservation>;
};

function pathAlive(pair: MeshPair, { a, b, hub, observations }: Observed, now: Date) {
    const [oa, ob] = [observations.get(a.id), observations.get(b.id)];
    if (pair.path === "HUB") {
        return hub !== undefined && shookRecently(oa, hub.name, now) && shookRecently(ob, hub.name, now);
    }
    if (pair.path === "RELAY") return false;
    return shookRecently(oa, b.name, now) || shookRecently(ob, a.name, now);
}

/** A Server back from a reboot, or one still busy with other work, proves nothing. */
function judges(observation: MeshObservation | undefined, peer: string, now: Date) {
    if (!observation || !reportFresh(observation, now) || !(peer in observation.handshakeAges)) return false;
    const old = (at: Date | null) => at !== null && now.getTime() - at.getTime() >= SETTLED_MS;
    return old(observation.connectedSince) && old(observation.appliedSince);
}

function pathDead(pair: MeshPair, { a, b, observations }: Observed, now: Date) {
    const [oa, ob] = [observations.get(a.id), observations.get(b.id)];
    if (pair.pathSince && now.getTime() - pair.pathSince.getTime() < HANDSHAKE_FRESH_SECONDS * 1000) return false;
    if (!judges(oa, b.name, now) || !judges(ob, a.name, now)) return false;
    return !shookRecently(oa, b.name, now) && !shookRecently(ob, a.name, now);
}

const afterStart = (pair: MeshPair, at: Date) => pair.stepStartedAt !== null && at >= pair.stepStartedAt;

function appliedStep(
    pair: MeshPair,
    observation: MeshObservation | undefined,
    peer: string,
    matches: (entry: MeshPeer | undefined) => boolean,
) {
    return (observation?.applied ?? []).some(
        (doc) => afterStart(pair, doc.createdAt) && matches(findPeer(doc.payload, peer)),
    );
}

function revertedStep(pair: MeshPair, observation: MeshObservation | undefined, peer: string) {
    return (observation?.applied ?? []).some(
        (doc) => afterStart(pair, doc.createdAt) && doc.reverted.some(({ server }) => server === peer),
    );
}

const findPeer = (payload: MeshDocument, name: string) => payload.peers.find((peer) => peer.server === name);

const LAN_BACK_OFF = [FAILED_PATH_MS, 4 * FAILED_PATH_MS];

function markFailed(pair: MeshPair, path: MeshPath, sides: { a: MeshServer; b: MeshServer }, now: Date): MeshPair {
    if (path === "DIRECT") return { ...pair, directFailedUntil: new Date(now.getTime() + FAILED_PATH_MS) };
    if (path !== "LAN") return pair;
    const signature = lanSignature(pair, sides.a, sides.b);
    const failures = (pair.lanFailedAddresses === signature ? pair.lanFailures : 0) + 1;
    const wait = LAN_BACK_OFF[failures - 1];
    return {
        ...pair,
        lanFailures: failures,
        lanFailedAddresses: signature,
        lanFailedUntil: wait === undefined ? null : new Date(now.getTime() + wait),
    };
}

const stopStep = (pair: MeshPair): MeshPair => ({
    ...pair,
    step: null,
    target: null,
    stepStartedAt: null,
    stepServerId: null,
});

function failTarget(pair: MeshPair, sides: { a: MeshServer; b: MeshServer }, now: Date): MeshPair {
    return stopStep(markFailed(pair, pair.target as MeshPath, sides, now));
}

function finish(pair: MeshPair, path: MeshPath, now: Date): MeshPair {
    const since = path === pair.path && pair.pathSince ? pair.pathSince : now;
    return { ...stopStep(pair), path, pathSince: since, deadSince: null };
}

/** A pair whose path still carries it keeps that path, unmarked. */
function timeOut(pair: MeshPair, sides: Observed, now: Date): MeshPair {
    return pathAlive(pair, sides, now) ? stopStep(pair) : failTarget(pair, sides, now);
}

const timedOut = (pair: MeshPair, now: Date, limit: number) =>
    pair.stepStartedAt !== null && now.getTime() - pair.stepStartedAt.getTime() > limit;

const otherSide = (sides: Observed, side: MeshServer) => (side.id === sides.a.id ? sides.b : sides.a);

function evaluateMove(pair: MeshPair, sides: Observed, now: Date): MeshPair {
    const trial = (entry: MeshPeer | undefined) => entry?.path === pair.target && entry.revertAfter !== null;
    const both = [sides.a, sides.b];
    if (both.some((side) => revertedStep(pair, sides.observations.get(side.id), otherSide(sides, side).name))) {
        return failTarget(pair, sides, now);
    }
    if (both.every((side) => appliedStep(pair, sides.observations.get(side.id), otherSide(sides, side).name, trial))) {
        return finish(pair, pair.target as MeshPath, now);
    }
    return timedOut(pair, now, STEP_TIMEOUT_MS) ? timeOut(pair, sides, now) : pair;
}

/** One carrier at a time. */
function evaluateSwap(pair: MeshPair, sides: Observed, now: Date): MeshPair {
    const carriers = swapCarriers(pair, sides.a, sides.b);
    const index = carriers.findIndex((side) => side.id === pair.stepServerId);
    const current = carriers[index];
    if (!current) return finish(pair, pair.target as MeshPath, now);
    const peer = otherSide(sides, current).name;
    const observation = sides.observations.get(current.id);
    if (revertedStep(pair, observation, peer)) return failTarget(pair, sides, now);
    const trial = (entry: MeshPeer | undefined) => entry?.path === pair.target && entry.revertAfter !== null;
    if (appliedStep(pair, observation, peer, trial)) {
        const next = carriers[index + 1];
        if (!next) return finish(pair, pair.target as MeshPath, now);
        return { ...pair, stepServerId: next.id, stepStartedAt: now };
    }
    return timedOut(pair, now, STEP_TIMEOUT_MS) ? timeOut(pair, sides, now) : pair;
}

/**
 * The Agent's clock is never compared with the control plane's: a report's handshake age is compared with how long
 * before the report's arrival the step started.
 */
function evaluateProbe(pair: MeshPair, sides: Observed, now: Date): MeshPair {
    const started = pair.stepStartedAt as Date;
    const shook = (side: MeshServer) => {
        const observation = sides.observations.get(side.id);
        const age = observation?.handshakeAges[otherSide(sides, side).name];
        const reportedAt = observation?.reportedAt;
        if (age == null || !reportedAt || reportedAt < started) return false;
        return age * 1000 < reportedAt.getTime() - started.getTime();
    };
    if (shook(sides.a) && shook(sides.b)) return { ...pair, step: "MOVE", stepStartedAt: now };
    return timedOut(pair, now, PROBE_TIMEOUT_MS) ? failTarget(pair, sides, now) : pair;
}

const hostAddress = (server: MeshServer) => `${server.meshAddress.split("/")[0]}/32`;
const addressesOf = (server: MeshServer) => [
    hostAddress(server),
    ...(server.containerSubnet ? [server.containerSubnet] : []),
];

function forwardsPair(hub: MeshServer, a: MeshServer, b: MeshServer, sides: Observed, since: Date | null) {
    return (sides.observations.get(hub.id)?.applied ?? []).some(
        (doc) =>
            since !== null &&
            doc.createdAt >= since &&
            doc.payload.self.forward.some((entry) => entry.from === hostAddress(a) && entry.to === hostAddress(b)),
    );
}

function evaluateForward(pair: MeshPair, sides: Observed, now: Date): MeshPair {
    const hub = hubFor(sides);
    if (!hub) {
        // No hub to come back to: a path that still works is kept, a dead one has nowhere else to go.
        return pathAlive(pair, sides, now) ? stopStep(pair) : finish(pair, basePath(pair, { ...sides, now }), now);
    }
    if (forwardsPair(hub, sides.a, sides.b, sides, pair.stepStartedAt)) return finish(pair, "HUB", now);
    if (!timedOut(pair, now, STEP_TIMEOUT_MS)) return pair;
    // The hub never confirmed: a direct path that still works is kept, a dead one moves to the hub regardless.
    return pathAlive(pair, sides, now) ? stopStep(pair) : finish(pair, "HUB", now);
}

const hubFor = (sides: { a: MeshServer; b: MeshServer; hub: MeshServer | undefined }) =>
    sides.hub && sides.hub.id !== sides.a.id && sides.hub.id !== sides.b.id ? sides.hub : undefined;

function evaluateStep(pair: MeshPair, sides: Observed, now: Date): MeshPair {
    // Without a hub to go through (lost, or now one of the pair), a probe or a move has no path to protect.
    if ((pair.step === "PROBE" || pair.step === "MOVE") && !hubFor(sides)) {
        return finish(pair, pair.target as MeshPath, now);
    }
    switch (pair.step) {
        case "SWAP":
            return evaluateSwap(pair, sides, now);
        case "MOVE":
            return evaluateMove(pair, sides, now);
        case "PROBE":
            return evaluateProbe(pair, sides, now);
        case "FORWARD":
            return evaluateForward(pair, sides, now);
        case null:
            return pair;
    }
}

/** A second dead sighting a minute later falls the pair back to its base path, marked failed. */
function settle(pair: MeshPair, sides: Observed, now: Date): MeshPair {
    const context = { ...sides, now };
    if (pair.path === "HUB" && !hubFor(sides) && sides.hub) return finish(pair, basePath(pair, context), now);
    if (pair.path !== "LAN" && pair.path !== "DIRECT") return pair;
    if (pathAlive(pair, sides, now)) return forgive({ ...pair, deadSince: null }, now);
    if (!pathDead(pair, sides, now)) return pair;
    if (!pair.deadSince) return { ...pair, deadSince: now };
    if (now.getTime() - pair.deadSince.getTime() < DEAD_CONFIRM_MS) return pair;
    const marked = markFailed(pair, pair.path, sides, now);
    return finish(marked, basePath(marked, context), now);
}

function forgive(pair: MeshPair, now: Date): MeshPair {
    const proven = pair.pathSince !== null && now.getTime() - pair.pathSince.getTime() > FAILED_PATH_MS;
    if (pair.path !== "LAN" || !proven || pair.lanFailures === 0) return pair;
    return { ...pair, lanFailures: 0, lanFailedAddresses: null, lanFailedUntil: null };
}

const STEP_FOR: Partial<Record<MeshPath, Partial<Record<MeshPath, MeshStep>>>> = {
    DIRECT: { LAN: "SWAP", HUB: "FORWARD" },
    LAN: { DIRECT: "SWAP", HUB: "FORWARD" },
    HUB: { LAN: "PROBE", DIRECT: "PROBE" },
};

function startChange(pair: MeshPair, desired: MeshPath, sides: Observed, now: Date): MeshPair {
    const step = STEP_FOR[pair.path]?.[desired];
    if (!step) return finish(pair, desired, now);
    const started: MeshPair = { ...pair, step, target: desired, stepStartedAt: now, stepServerId: null };
    if (step !== "SWAP") return started;
    const [first] = swapCarriers(started, sides.a, sides.b);
    return first ? { ...started, stepServerId: first.id } : finish(pair, desired, now);
}

function swapCarriers(pair: MeshPair, a: MeshServer, b: MeshServer): MeshServer[] {
    if (!pair.target) return [];
    const target = pair.target;
    const ordered = a.id === pair.serverAId ? [a, b] : [b, a];
    return ordered.filter((self) => {
        const peer = self === a ? b : a;
        const before = endpointFor(self, peer, pair.path);
        const after = endpointFor(self, peer, target);
        return before !== null && after !== null && before !== after;
    });
}

function newPair(a: MeshServer, b: MeshServer): MeshPair {
    const [first, second] = a.id < b.id ? [a, b] : [b, a];
    return {
        serverAId: first.id,
        serverBId: second.id,
        path: "RELAY",
        step: null,
        target: null,
        stepStartedAt: null,
        stepServerId: null,
        pathSince: null,
        lanFailedUntil: null,
        lanFailures: 0,
        lanFailedAddresses: null,
        directFailedUntil: null,
        deadSince: null,
    };
}

type Planning = {
    servers: MeshServer[];
    known: Map<string, MeshPair>;
    hub: MeshServer | undefined;
    observations: ReadonlyMap<string, MeshObservation>;
    now: Date;
};

function evaluatePairs({ servers, known, hub, observations, now }: Planning) {
    const pairs = new Map<string, MeshPair>();
    for (const [index, a] of servers.entries()) {
        for (const b of servers.slice(index + 1)) {
            const key = pairKey(a.id, b.id);
            const existing = known.get(key);
            const sides = { a, b, hub, observations };
            if (!existing) {
                const fresh = newPair(a, b);
                pairs.set(key, finish(fresh, basePath(fresh, { a, b, hub, now }), now));
                continue;
            }
            const evaluated = evaluateStep(existing, sides, now);
            pairs.set(key, evaluated.step ? evaluated : settle(evaluated, sides, now));
        }
    }
    return pairs;
}

/** Never to RELAY while it works, never via a hub being changed. */
function mayStart(pair: MeshPair, desired: MeshPath, sides: Observed, changingHub: boolean, now: Date) {
    if (desired === pair.path) return false;
    if (desired === "RELAY" && pathAlive(pair, sides, now)) return false;
    return !(changingHub && (desired === "HUB" || pair.path === "HUB"));
}

/** At most one step starts per Server. */
function advancePairs(planning: Planning, changingHub: boolean): Map<string, MeshPair> {
    const pairs = evaluatePairs(planning);
    const byId = new Map(planning.servers.map((server) => [server.id, server]));
    const busy = new Set([...pairs.values()].filter((p) => p.step).flatMap((p) => [p.serverAId, p.serverBId]));
    for (const [key, pair] of [...pairs.entries()].sort(([x], [y]) => x.localeCompare(y))) {
        if (pair.step || !planning.known.has(key) || busy.has(pair.serverAId) || busy.has(pair.serverBId)) continue;
        const a = byId.get(pair.serverAId) as MeshServer;
        const b = byId.get(pair.serverBId) as MeshServer;
        const sides = { a, b, hub: planning.hub, observations: planning.observations };
        const desired = desiredPath(pair, { a, b, hub: planning.hub, now: planning.now });
        if (!mayStart(pair, desired, sides, changingHub, planning.now)) continue;
        const next = startChange(pair, desired, sides, planning.now);
        pairs.set(key, next);
        if (next.step) for (const id of [next.serverAId, next.serverBId]) busy.add(id);
    }
    return pairs;
}

/** One heard from first, then one with no pair through a hub or in a step, then by name. */
function candidateHub(input: MeshPlanInput, servers: MeshServer[], except: (string | null)[]) {
    const unsettled = new Set(
        input.pairs
            .filter((pair) => pair.path === "HUB" || pair.step)
            .flatMap((pair) => [pair.serverAId, pair.serverBId]),
    );
    const silent = (server: MeshServer) => {
        const observation = input.observations.get(server.id);
        return reportFresh(observation, input.now) || observation?.connectedSince ? 0 : 1;
    };
    return servers
        .filter((server) => canBeHub(server) && !except.includes(server.id))
        .sort(
            (x, y) =>
                silent(x) - silent(y) ||
                Number(unsettled.has(x.id)) - Number(unsettled.has(y.id)) ||
                x.name.localeCompare(y.name),
        )[0];
}

/** A probe would need three rounds to tell. */
function deadToPeers(hub: MeshServer, input: MeshPlanInput, byId: Map<string, MeshServer>) {
    const through = input.pairs.filter(
        (pair) => pair.path === "HUB" && !pair.step && pair.serverAId !== hub.id && pair.serverBId !== hub.id,
    );
    if (through.length === 0) return false;
    return through.every((pair) =>
        [pair.serverAId, pair.serverBId].every((id) => {
            const observation = input.observations.get(id);
            return (
                byId.has(id) &&
                judges(observation, hub.name, input.now) &&
                !shookRecently(observation, hub.name, input.now)
            );
        }),
    );
}

const forwardedByHub = (pair: MeshPair) => pair.path === "HUB" || pair.step === "FORWARD";

const NO_HUB: MeshHub = { id: null, nextId: null, changeStartedAt: null };

function nextHubReady(
    next: MeshServer,
    servers: MeshServer[],
    pairs: MeshPair[],
    stored: MeshHub,
    observations: Planning["observations"],
) {
    const byId = new Map(servers.map((server) => [server.id, server]));
    return pairs
        .filter((pair) => forwardedByHub(pair) && pair.serverAId !== next.id && pair.serverBId !== next.id)
        .every((pair) => {
            const a = byId.get(pair.serverAId);
            const b = byId.get(pair.serverBId);
            if (!a || !b) return true;
            return forwardsPair(next, a, b, { a, b, hub: next, observations }, stored.changeStartedAt);
        });
}

/**
 * A hub that is gone is replaced at once; one still carrying pairs is replaced by a step: the next hub forwards every
 * pair first.
 */
function resolveHub(input: MeshPlanInput, servers: MeshServer[]): MeshHub {
    const stored = input.hub ?? NO_HUB;
    const byId = new Map(servers.map((server) => [server.id, server]));
    const current = stored.id ? byId.get(stored.id) : undefined;
    if (current && canBeHub(current) && !deadToPeers(current, input, byId)) return settledHub(current);
    const pending = stored.nextId ? byId.get(stored.nextId) : undefined;
    if (current && pending && canBeHub(pending)) return pendingHub(input, servers, stored, pending);
    return replaceHub(input, servers, current);
}

const settledHub = (hub: MeshServer): MeshHub => ({ id: hub.id, nextId: null, changeStartedAt: null });

/** A next hub that has not confirmed within STEP_TIMEOUT_MS is never settled on: the change starts again. */
function pendingHub(input: MeshPlanInput, servers: MeshServer[], stored: MeshHub, next: MeshServer): MeshHub {
    if (nextHubReady(next, servers, input.pairs, stored, input.observations)) return settledHub(next);
    const started = stored.changeStartedAt;
    if (started === null || input.now.getTime() - started.getTime() <= STEP_TIMEOUT_MS) return stored;
    const other = candidateHub(input, servers, [stored.id, next.id]);
    return { id: stored.id, nextId: (other ?? next).id, changeStartedAt: input.now };
}

function replaceHub(input: MeshPlanInput, servers: MeshServer[], current: MeshServer | undefined): MeshHub {
    const candidate = candidateHub(input, servers, [current?.id ?? null]);
    if (!candidate) return current ? settledHub(current) : NO_HUB;
    if (!current) return settledHub(candidate);
    const through = input.pairs.some(
        (pair) => forwardedByHub(pair) && pair.serverAId !== current.id && pair.serverBId !== current.id,
    );
    return through ? { id: current.id, nextId: candidate.id, changeStartedAt: input.now } : settledHub(candidate);
}

function endpointFor(self: MeshServer, peer: MeshServer, path: MeshPath): string | null {
    if (path === "LAN") {
        const lan = sharedLan(self, peer);
        return lan ? `${lan.b}:${PRIVATE_NETWORK_PORT}` : null;
    }
    if (path === "DIRECT") return isPublic(peer) ? peer.publicEndpoint : null;
    return null;
}

const routedViaHub = (pair: MeshPair) => pair.path === "HUB" && pair.step !== "MOVE";

type DocumentContext = {
    servers: MeshServer[];
    pairs: Map<string, MeshPair>;
    hub: MeshServer | undefined;
    /** It forwards every pair the hub does, and nothing routes through it yet. */
    nextHub: MeshServer | undefined;
};

const blankPeer = (peer: MeshServer, path: MeshPath): MeshPeer => ({
    server: peer.name,
    publicKey: peer.publicKey,
    path,
    endpoint: null,
    previousEndpoint: null,
    revertAfter: null,
    via: null,
    probe: false,
    allowedIps: [],
    keepalive: null,
});

/** Kept alive from both sides so an idle pair still handshakes and is never taken for dead. */
function directPeer(self: MeshServer, peer: MeshServer, path: MeshPath, allowedIps: string[]): MeshPeer {
    const endpoint = endpointFor(self, peer, path);
    return { ...blankPeer(peer, path), endpoint, allowedIps, keepalive: MESH_KEEPALIVE_SECONDS };
}

function allowedIpsFor(self: MeshServer, peer: MeshServer, context: DocumentContext) {
    if (context.hub?.id !== peer.id) return addressesOf(peer);
    const throughHub = context.servers.filter((other) => {
        if (other.id === self.id || other.id === peer.id) return false;
        const pair = context.pairs.get(pairKey(self.id, other.id));
        return pair !== undefined && routedViaHub(pair);
    });
    return [...addressesOf(peer), ...throughHub.flatMap(addressesOf)];
}

const viaFor = (self: MeshServer, peer: MeshServer, context: DocumentContext) =>
    hubFor({ a: self, b: peer, hub: context.hub });

function swapPeer(self: MeshServer, peer: MeshServer, pair: MeshPair, context: DocumentContext): MeshPeer {
    const target = pair.target as MeshPath;
    const carriers = swapCarriers(pair, self, peer);
    const index = carriers.findIndex((side) => side.id === self.id);
    const current = carriers.findIndex((side) => side.id === pair.stepServerId);
    const allowedIps = allowedIpsFor(self, peer, context);
    if (index === -1 || index > current) return directPeer(self, peer, pair.path, allowedIps);
    if (index < current) return directPeer(self, peer, target, allowedIps);
    return {
        ...directPeer(self, peer, target, allowedIps),
        previousEndpoint: endpointFor(self, peer, pair.path),
        revertAfter: SWAP_REVERT_SECONDS,
    };
}

function trialPeer(self: MeshServer, peer: MeshServer, pair: MeshPair, context: DocumentContext): MeshPeer {
    const target = pair.target as MeshPath;
    const hub = viaFor(self, peer, context);
    if (pair.step === "SWAP") return swapPeer(self, peer, pair, context);
    // Without a hub the step has nothing to protect: the planner finishes it, and its documents are the target's.
    if (!hub) return directPeer(self, peer, target, addressesOf(peer));
    if (pair.step === "PROBE") {
        const endpoint = endpointFor(self, peer, target);
        return { ...blankPeer(peer, "HUB"), endpoint, via: hub.name, probe: true, keepalive: MESH_KEEPALIVE_SECONDS };
    }
    return { ...directPeer(self, peer, target, addressesOf(peer)), via: hub.name, revertAfter: MOVE_REVERT_SECONDS };
}

function peerFor(self: MeshServer, peer: MeshServer, context: DocumentContext): MeshPeer {
    const pair = context.pairs.get(pairKey(self.id, peer.id)) as MeshPair;
    if (pair.step === "SWAP" || pair.step === "PROBE" || pair.step === "MOVE") {
        return trialPeer(self, peer, pair, context);
    }
    if (pair.path === "HUB") {
        const hub = viaFor(self, peer, context);
        if (hub) return { ...blankPeer(peer, "HUB"), via: hub.name };
        // A hub that is one of the two is the other's direct peer.
        return context.hub
            ? directPeer(self, peer, "DIRECT", allowedIpsFor(self, peer, context))
            : blankPeer(peer, "RELAY");
    }
    if (pair.path === "RELAY") return blankPeer(peer, "RELAY");
    return directPeer(self, peer, pair.path, allowedIpsFor(self, peer, context));
}

function forwardedPairs(self: MeshServer, context: DocumentContext): [MeshServer, MeshServer][] {
    if (context.hub?.id !== self.id && context.nextHub?.id !== self.id) return [];
    const byId = new Map(context.servers.map((server) => [server.id, server]));
    const outside = new Set([self.id, context.hub?.id]);
    return [...context.pairs.values()].flatMap((pair) => {
        const a = byId.get(pair.serverAId);
        const b = byId.get(pair.serverBId);
        if (!a || !b || !forwardedByHub(pair) || outside.has(a.id) || outside.has(b.id)) return [];
        return [[a, b] as [MeshServer, MeshServer]];
    });
}

function forwardsOf(self: MeshServer, context: DocumentContext) {
    const forward = forwardedPairs(self, context).flatMap(([a, b]) =>
        addressesOf(a).flatMap((x) =>
            addressesOf(b).flatMap((y) => [
                { from: x, to: y },
                { from: y, to: x },
            ]),
        ),
    );
    return forward.sort((x, y) => x.from.localeCompare(y.from) || x.to.localeCompare(y.to));
}

function documentFor(self: MeshServer, context: DocumentContext): PlannedDocument {
    const peers = context.servers
        .filter((server) => server.id !== self.id)
        .sort((x, y) => x.name.localeCompare(y.name))
        .map((peer) => peerFor(self, peer, context));
    const payload: MeshDocument = {
        self: {
            address: self.meshAddress,
            listenPort: PRIVATE_NETWORK_PORT,
            containerSubnet: self.containerSubnet,
            forward: forwardsOf(self, context),
        },
        peers,
    };
    return { revision: meshRevision(payload), payload };
}

/** The planner builds every object with its keys in one order, so the JSON hash is stable. */
function meshRevision(payload: MeshDocument) {
    return `sha256:${createHash("sha256").update(JSON.stringify(payload)).digest("hex")}`;
}

function documentsFor(servers: MeshServer[], pairs: Map<string, MeshPair>, hub: MeshHub) {
    const byId = new Map(servers.map((server) => [server.id, server]));
    const context: DocumentContext = {
        servers,
        pairs,
        hub: hub.id ? byId.get(hub.id) : undefined,
        nextHub: hub.nextId ? byId.get(hub.nextId) : undefined,
    };
    return new Map(servers.map((server) => [server.id, documentFor(server, context)]));
}

/** A pair missing is on its base path. Without a stored hub, the hub is the one a plan would choose. */
function standingPairs(servers: MeshServer[], pairs: MeshPair[], hub: MeshServer | undefined, now: Date) {
    const known = new Map(pairs.map((pair) => [pairKey(pair.serverAId, pair.serverBId), pair]));
    const standing = new Map<string, MeshPair>();
    for (const [index, a] of servers.entries()) {
        for (const b of servers.slice(index + 1)) {
            const fresh = newPair(a, b);
            standing.set(
                pairKey(a.id, b.id),
                known.get(pairKey(a.id, b.id)) ?? finish(fresh, basePath(fresh, { a, b, hub, now }), now),
            );
        }
    }
    return standing;
}

export function meshDocuments(
    servers: MeshServer[],
    pairs: MeshPair[],
    now: Date,
    storedHub?: MeshHub,
): Map<string, PlannedDocument> {
    const sorted = [...servers].sort((x, y) => x.id.localeCompare(y.id));
    // So the hub resolves with every pair it carries: a change in flight stays pending until the next hub forwards them
    // all.
    const stored = { servers: sorted, pairs, hub: storedHub, observations: new Map<string, MeshObservation>(), now };
    const standingHub = sorted.find((server) => server.id === storedHub?.id) ?? candidateHub(stored, sorted, []);
    const input = { ...stored, pairs: [...standingPairs(sorted, pairs, standingHub, now).values()] };
    const hub = resolveHub(input, sorted);
    const hubServer = sorted.find((server) => server.id === hub.id);
    return documentsFor(sorted, standingPairs(sorted, pairs, hubServer, now), hub);
}

/** Pairs of Servers not in `servers` are left out. */
export function planMesh(input: MeshPlanInput): {
    pairs: MeshPair[];
    hub: MeshHub;
    documents: Map<string, PlannedDocument>;
} {
    const servers = [...input.servers].sort((x, y) => x.id.localeCompare(y.id));
    const hub = resolveHub(input, servers);
    const hubServer = servers.find((server) => server.id === hub.id);
    const known = new Map(input.pairs.map((pair) => [pairKey(pair.serverAId, pair.serverBId), pair]));
    const pairs = advancePairs(
        { servers, known, hub: hubServer, observations: input.observations, now: input.now },
        hub.nextId !== null,
    );
    return { pairs: [...pairs.values()], hub, documents: documentsFor(servers, pairs, hub) };
}
