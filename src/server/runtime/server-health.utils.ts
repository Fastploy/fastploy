import { SERVER_QUIET_MS } from "../compute/server-connection.utils";
import { isMassSuspicion, type LossEvidence, leaseContactsZodModel } from "./server-loss.utils";

/**
 * The failure detector's rules, defined here and nowhere else. Pure: `src/worker/jobs/server-health.service.ts` gathers
 * the facts.
 */

/** A Server without a session whose last heartbeat is this old is suspect. */
const SUSPECT_AFTER_MS = 30_000;
/** Three heartbeats missed. */
const LOST_AFTER_MS = SERVER_QUIET_MS;
/** Nothing is declared lost this soon after a gateway restarted, the worker started observing, or mass suspicion. */
const CALM_MS = 60_000;
/**
 * Peers probe every 5 s and report every 15 s, so a live Server's contact is at most about 20 s old; a dead one's is at
 * least 30 s once it is lost.
 */
const PEER_CONTACT_FRESH_MS = 25_000;

/** Times are on the control plane's clocks. */
export type HealthFacts = {
    id: string;
    sessionOpen: boolean;
    heartbeatAt: Date | null;
    sessionClosedAt: Date | null;
    peerContactAt: Date | null;
};

type Health = "HEALTHY" | "SUSPECT" | "LOST";

/** Never earlier than the worker started observing, so time the worker did not see never counts. */
function quietSince(server: HealthFacts, observingSince: Date): number | undefined {
    if (server.sessionOpen || !server.heartbeatAt) return undefined;
    return Math.max(server.heartbeatAt.getTime(), observingSince.getTime());
}

export function healthOf(server: HealthFacts, now: Date, observingSince: Date): Health {
    const since = quietSince(server, observingSince);
    if (since === undefined) return "HEALTHY";
    const quiet = now.getTime() - since;
    if (quiet >= LOST_AFTER_MS) return "LOST";
    return quiet >= SUSPECT_AFTER_MS ? "SUSPECT" : "HEALTHY";
}

function suspectedAt(server: HealthFacts, observingSince: Date): Date {
    const since = quietSince(server, observingSince) ?? 0;
    return new Date(Math.max(since + SUSPECT_AFTER_MS, server.sessionClosedAt?.getTime() ?? 0));
}

export type Hold = "OBSERVING" | "GATEWAY_RESTART" | "MASS_SUSPICION";

type ComputeHealth = {
    health: Map<string, Health>;
    /** Lost Servers to act on now: none while the Compute is held, nor one a peer still reaches. */
    lost: string[];
    /** Lost Servers another Server still reaches: the control plane alone lost them, so nothing moves. */
    partitioned: string[];
    hold: Hold | undefined;
    massSuspicion: boolean;
};

export type Calm = { at: Date; hold: Hold };

function holdOf(massSuspicion: boolean, calm: Calm, now: Date): Hold | undefined {
    if (massSuspicion) return "MASS_SUSPICION";
    return now.getTime() - calm.at.getTime() < CALM_MS ? calm.hold : undefined;
}

/**
 * `calm` is the latest of the worker's observing start, the newest gateway's start and the end of the last mass
 * suspicion: nothing is declared lost within 60 s of it.
 */
export function judgeCompute(
    servers: readonly HealthFacts[],
    now: Date,
    observingSince: Date,
    calm: Calm,
): ComputeHealth {
    const health = new Map(servers.map((server) => [server.id, healthOf(server, now, observingSince)]));
    const quiet = servers.filter(({ id }) => health.get(id) !== "HEALTHY");
    const massSuspicion = isMassSuspicion(
        quiet.map((server) => suspectedAt(server, observingSince)),
        servers.length,
    );
    const hold = holdOf(massSuspicion, calm, now);
    const lostServers = servers.filter(({ id }) => health.get(id) === "LOST");
    const reached = (server: HealthFacts) =>
        !!server.peerContactAt && now.getTime() - server.peerContactAt.getTime() < PEER_CONTACT_FRESH_MS;
    return {
        health,
        lost: hold ? [] : lostServers.filter((server) => !reached(server)).map(({ id }) => id),
        partitioned: lostServers.filter(reached).map(({ id }) => id),
        hold,
        massSuspicion,
    };
}

/**
 * Back once its rows agree with its Agent's state and it applied the document that no longer holds the Replicas started
 * elsewhere.
 */
export function hasReturned(server: {
    lostAt: Date;
    sessionOpen: boolean;
    heartbeatAt: Date | null;
    appliedRevision: string | null;
    desiredRevision: string;
    snapshotWanted: boolean;
}): boolean {
    const heard = server.sessionOpen || (!!server.heartbeatAt && server.heartbeatAt > server.lostAt);
    return heard && server.appliedRevision === server.desiredRevision && !server.snapshotWanted;
}

/** A pair kept alive rekeys every 2 minutes, and each Agent reports its handshakes every minute. */
const HANDSHAKE_FRESH_MS = 240_000;

export function latestContacts(leases: readonly { serverId: string; contacts: unknown }[]): Map<string, Date> {
    const latest = new Map<string, Date>();
    for (const { serverId, contacts } of leases) {
        for (const { server, at } of leaseContactsZodModel.catch([]).parse(contacts)) {
            if (!at || server === serverId) continue;
            const time = new Date(at);
            if (time > (latest.get(server) ?? new Date(0))) latest.set(server, time);
        }
    }
    return latest;
}

/** The report's time less the handshake's age at it, in seconds. */
export function latestHandshakes(
    reports: readonly { serverId: string; reportedAt: Date | null; ages: Record<string, number | null> }[],
): Map<string, Date> {
    const latest = new Map<string, Date>();
    for (const { serverId, reportedAt, ages } of reports) {
        if (!reportedAt) continue;
        for (const [peer, age] of Object.entries(ages)) {
            if (age === null || peer === serverId) continue;
            const time = new Date(reportedAt.getTime() - age * 1000);
            if (time > (latest.get(peer) ?? new Date(0))) latest.set(peer, time);
        }
    }
    return latest;
}

/** `outsideAnswered` is undefined before a probe made since the loss ran. */
export function lossSignals(
    server: { sessionOpen: boolean; handshakeAt: Date | undefined },
    outsideAnswered: boolean | undefined,
    now: Date,
): LossEvidence["signals"] {
    return {
        noSession: !server.sessionOpen,
        noHandshake: !server.handshakeAt || now.getTime() - server.handshakeAt.getTime() >= HANDSHAKE_FRESH_MS,
        outsideProbeFails: outsideAnswered === false,
    };
}

/** Only then does an App stuck on it open an Alert. */
export const declaredLost = (signals: LossEvidence["signals"]) =>
    signals.noSession && signals.noHandshake && signals.outsideProbeFails;
