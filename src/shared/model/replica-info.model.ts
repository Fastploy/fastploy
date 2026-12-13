import * as z from "zod";

/**
 * Whether a Replica's Server answers: LOST once the failure detector declared it lost, until it is back; UNREACHABLE
 * while it has no session and missed three heartbeats.
 */
const serverReachZodModel = z.enum(["CONNECTED", "UNREACHABLE", "LOST"]);

export type ServerReach = z.infer<typeof serverReachZodModel>;

/**
 * One of an App's live Replicas as the Overview, the logs and the terminal show it: its ID, the Server it runs on and
 * what that Server last reported.
 */
export const replicaInfoZodModel = z.object({
    replicaId: z.string(),
    serverName: z.string(),
    phase: z.string(),
    ready: z.boolean(),
    /** Taken out of rotation on its way out, as an older version's Replica is once a newer one is ready. */
    draining: z.boolean(),
    restarts: z.number().int(),
    /** A Server that doesn't answer leaves its Replica's last report standing, so its phase says nothing. */
    serverReach: serverReachZodModel,
});

export type ReplicaInfoModel = z.infer<typeof replicaInfoZodModel>;

/** Where a Replica runs and its state, without its restarts, which change too often to send with every live status. */
export type ReplicaPlacement = Omit<ReplicaInfoModel, "restarts">;

/** A Replica's phase in words: "RUNNING" reads "Running". */
const replicaPhaseLabel = (phase: string) => phase.charAt(0) + phase.slice(1).toLowerCase();

const AWAY_LABELS: Record<Exclude<ServerReach, "CONNECTED">, string> = {
    UNREACHABLE: "Server offline",
    LOST: "Server lost",
};

/** "Running", or what its Server's state says instead: "Server offline", "Server lost". */
export const replicaLabel = ({ phase, serverReach }: Pick<ReplicaInfoModel, "phase" | "serverReach">) =>
    serverReach === "CONNECTED" ? replicaPhaseLabel(phase) : AWAY_LABELS[serverReach];
