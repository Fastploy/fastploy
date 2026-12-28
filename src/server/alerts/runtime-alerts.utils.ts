import type { AlertKind } from "@prisma/client";
import { dateFormat } from "@/shared/format/date";
import { serverPath } from "@/shared/utils/dashboard-paths.utils";
import type { Problem } from "../runtime/rollout-decide.utils";
import type { LossBlock } from "../runtime/server-loss.utils";
import { type AlertInput, serverSubjectName } from "./alert.service";

const { formatDateTime } = dateFormat("UTC");

type ServerRow = {
    id: string;
    name: string;
    computeId: string;
    compute: { name: string; organizationId: string };
};

export function serverAlert(server: ServerRow, kind: AlertKind, detail: string): AlertInput {
    return {
        organizationId: server.compute.organizationId,
        kind,
        subjectId: server.id,
        subjectName: serverSubjectName(server.name, server.compute.name),
        path: serverPath(server.computeId, server.name),
        detail,
        computeId: server.computeId,
    };
}

/**
 * Without another Server online the Compute's Apps may be down, or still serve while only the Agent is cut off; with one, Apps keep serving from their Replicas
 * there.
 */
export function offlineDetail(lastSeenAt: Date | null, othersOnline: boolean) {
    const heard = `Fastploy has not heard from this Server since ${formatDateTime(lastSeenAt) || "it was added"}.`;
    if (!othersOnline) return `${heard} No other Server of its Compute is connected, so its Apps may be down.`;
    return `${heard} Apps with Replicas on other Servers keep serving from them; its own Replicas read Unknown until it is back.`;
}

type ServerHealth = {
    runtimeHealthy: boolean | null;
    /** False once Fastploy knows that the firewall isn't protecting the Server. */
    firewallWorks: boolean | null;
    memoryPressure: boolean;
    /** True only once its Agent had time to remove unused images. */
    diskPressure: boolean;
    pidPressure: boolean;
};

export const STAYS_SHORT_OF_DISK =
    "The Server stays low on disk space, also after its Agent had time to remove unused images, so images, logs and Volumes may fail to write. Delete Volumes you no longer need or add disk.";

/** Worst first. */
const SERVER_PROBLEMS: { matches: (health: ServerHealth) => boolean; detail: string }[] = [
    {
        // The service that runs Apps starts only while the firewall's rules are live.
        matches: ({ runtimeHealthy, firewallWorks }) => runtimeHealthy === false && firewallWorks === false,
        detail: "This Server's Apps are down because its firewall isn't working: Fastploy starts no App while the Server's private ports are open to anyone. It keeps trying to load the firewall, and the Apps start by themselves once it works. If this lasts, run `fastploy-agent repair` on the Server.",
    },
    {
        matches: ({ runtimeHealthy, firewallWorks }) => runtimeHealthy === false && firewallWorks !== false,
        detail: "The Server is up and its Agent checks in, but the service that runs Apps on it stopped responding, so Fastploy can't start or stop Replicas there. Restart the Server from the Servers tab if this lasts.",
    },
    {
        matches: ({ memoryPressure }) => memoryPressure,
        detail: "The Server is low on memory, so its Replicas may run out of it. Lower its Apps' memory or add memory.",
    },
    {
        matches: ({ diskPressure }) => diskPressure,
        detail: STAYS_SHORT_OF_DISK,
    },
    {
        matches: ({ pidPressure }) => pidPressure,
        detail: "The Server runs too many processes for new Replicas to start. Check what runs on it.",
    },
];

export function serverHealthDetail(health: ServerHealth): string | undefined {
    const found = SERVER_PROBLEMS.filter(({ matches }) => matches(health)).map(({ detail }) => detail);
    return found.length > 0 ? found.join(" ") : undefined;
}

/** A Replica that is only not ready yet opens none of its own. */
const REPLICA_ALERTS: Partial<Record<Problem["kind"], AlertKind>> = {
    CRASH: "REPLICA_CRASH_LOOP",
    OUT_OF_MEMORY: "REPLICA_OUT_OF_MEMORY",
    IMAGE: "IMAGE_PULL_FAILED",
};

/**
 * One crash alone is not enough: after a Server restart every App starts at once, so one can miss its startup Health
 * Check or find its database not up yet. The Agent restarts the count at a Server restart, so a crash loop after it
 * still alerts at its second crash.
 */
const CRASHES_TO_ALERT = 2;

/** Crashes in a row, as the Server's Agent counts them. */
export type ReplicaProblem = Problem & { crashes: number };

export function replicaAlertKinds(problems: ReplicaProblem[]): Map<AlertKind, string> {
    const kinds = new Map<AlertKind, string>();
    for (const problem of problems) {
        const kind = REPLICA_ALERTS[problem.kind];
        if (problem.kind === "CRASH" && problem.crashes < CRASHES_TO_ALERT) continue;
        if (kind && !kinds.has(kind)) kinds.set(kind, problem.detail);
    }
    return kinds;
}

/** Apps roll out without taking a Replica down first, so the App still serves from those that are ready. */
export function notRunningDetail(ready: number, wanted: number, since: Date, cause: string | undefined) {
    const count =
        ready === 0
            ? `No Replica has been ready since ${formatDateTime(since)}.`
            : `Only ${ready} of ${wanted} Replicas have been ready since ${formatDateTime(since)}; the App still serves from ${ready === 1 ? "that one" : "those"}.`;
    return `${count} ${cause ?? "Check the App's logs."}`;
}

/** NOBODY_TAKES_IT: the loss is confirmed, but the Servers that confirmed it are closed or lack its App's variables. */
export type StaysBecause = LossBlock | "NOBODY_TAKES_IT";

const BLOCKED_WORDS: Record<StaysBecause, (peer: string) => string> = {
    NO_TAKEOVER_SET: () => "no other Server of the Compute runs Apps to take it",
    NOBODY_TAKES_IT: () =>
        "none of them can run it yet: a Server takes it once it is open to Apps and holds the App's variables",
    DISTURBED: () =>
        "Fastploy's own view of the Servers was disturbed since then (its gateway restarted, or most Servers went quiet at once)",
    MEMBER_SILENT: (peer) => `${peer} has not reported since, so it can't confirm the lost Server is gone`,
    MEMBER_NOT_WATCHING: (peer) => `${peer} has not watched the lost Server long enough to confirm it is gone`,
    MEMBER_CONTACTED: (peer) =>
        `${peer} heard from it more than a minute after it last reported to Fastploy, so it may still be running`,
};

/**
 * Data never moves by itself; "Restore on another Server" brings it back elsewhere from its Backups. `peer` names the
 * Server that could not confirm the loss.
 */
export function stuckOnLostServerDetail(
    stuck: { app: string; server: string; lostAt: Date } & (
        | { why: "DATA"; note?: string }
        | { why: "RESTORING"; target: string }
        | { why: "UNPLACED"; detail: string }
        | { why: StaysBecause; workload: "cron job" | "database"; peer?: string }
    ),
) {
    const lost = `${stuck.server}, which Fastploy lost at ${formatDateTime(stuck.lostAt)}`;
    if (stuck.why === "RESTORING")
        return `${stuck.app} ran on ${lost}. Fastploy is restoring it on ${stuck.target}, where it starts next.`;
    if (stuck.why === "UNPLACED")
        return `${stuck.app} ran on ${lost}, and can't start on another Server yet. ${stuck.detail} Fastploy keeps trying, and it runs again when ${stuck.server} is back.`;
    const back = `It runs again when ${stuck.server} is back.`;
    if (stuck.why === "DATA") {
        const why = stuck.note ?? "Fastploy never moves data by itself, as the Server may still be running it.";
        return `${stuck.app} keeps its data on ${lost}. ${why} ${back} Restore on another Server starts it elsewhere from its latest Backups now.`;
    }
    const reason = BLOCKED_WORDS[stuck.why](stuck.peer ?? "another Server");
    return `${stuck.app}'s ${stuck.workload} stays on ${lost}: Fastploy moves it only once every other Server confirms the lost one is gone, and ${reason}. ${back}`;
}
