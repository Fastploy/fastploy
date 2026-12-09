export type AssignmentServer = {
    id: string;
    roles: readonly string[];
    status: string;
    schedulable: boolean;
    connected: boolean;
    capabilities: readonly string[];
};

export type AssignedJob = {
    jobId: string;
    serverId: string | null;
    movingTo: string | null;
    /** Null before the App has one, when any Server will do. */
    sealedOn: ReadonlySet<string> | null;
};

/** `from` equal to `to` calls off a move under way. */
type JobMove = { jobId: string; from: string | null; to: string };

function open(server: AssignmentServer): boolean {
    return (
        server.roles.includes("general") &&
        server.status === "ACTIVE" &&
        server.connected &&
        server.schedulable &&
        server.capabilities.includes("tasks")
    );
}

/** One that is merely unreachable keeps its jobs; only the lease rule moves a lost Server's. */
function keeps(server: AssignmentServer | undefined): boolean {
    return !!server && server.roles.includes("general") && server.status === "ACTIVE" && server.schedulable;
}

const canTake = (job: AssignedJob, server: AssignmentServer) =>
    open(server) && (job.sealedOn === null || job.sealedOn.has(server.id));

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * When the open Servers' counts differ by more than one, one job moves from the fullest to the emptiest, so a Server
 * that joins takes its share one job at a time.
 */
export function jobAssignment(servers: readonly AssignmentServer[], jobs: readonly AssignedJob[]): JobMove[] {
    const byServer = new Map(servers.map((server) => [server.id, server]));
    const where = new Map(jobs.map((job) => [job.jobId, job.movingTo ?? job.serverId]));
    const load = (serverId: string) => [...where.values()].filter((id) => id === serverId).length;
    const emptiest = (job: AssignedJob) =>
        servers.filter((server) => canTake(job, server)).toSorted((a, b) => load(a.id) - load(b.id) || byId(a, b))[0];
    const moves: JobMove[] = [];
    const sorted = jobs.toSorted((a, b) => byId({ id: a.jobId }, { id: b.jobId }));
    for (const job of sorted) {
        const current = job.serverId ? byServer.get(job.serverId) : undefined;
        const decision = decide(job, current, job.movingTo ? byServer.get(job.movingTo) : undefined);
        if (decision === "stay") continue;
        if (decision === "call off" && current) {
            moves.push({ jobId: job.jobId, from: current.id, to: current.id });
            where.set(job.jobId, current.id);
            continue;
        }
        where.delete(job.jobId);
        const to = emptiest(job);
        where.set(job.jobId, to?.id ?? job.movingTo ?? job.serverId);
        if (to) moves.push({ jobId: job.jobId, from: current?.id ?? null, to: to.id });
    }
    const rebalance = rebalanceMove(servers, sorted, where, moves);
    return rebalance ? [...moves, rebalance] : moves;
}

function decide(
    job: AssignedJob,
    current: AssignmentServer | undefined,
    target: AssignmentServer | undefined,
): "stay" | "call off" | "move" {
    const stays = !!current && keeps(current) && (job.sealedOn === null || job.sealedOn.has(current.id));
    if (!job.movingTo) return stays ? "stay" : "move";
    if (target && canTake(job, target)) return "stay";
    return stays ? "call off" : "move";
}

function rebalanceMove(
    servers: readonly AssignmentServer[],
    jobs: readonly AssignedJob[],
    where: Map<string, string | null>,
    moves: readonly JobMove[],
): JobMove | undefined {
    const candidates = servers.filter(open).toSorted(byId);
    if (candidates.length < 2) return undefined;
    const counts = candidates.map((server) => ({
        server,
        count: [...where.values()].filter((id) => id === server.id).length,
    }));
    const fullest = counts.reduce((a, b) => (b.count > a.count ? b : a));
    const moving = new Set(moves.map(({ jobId }) => jobId));
    for (const emptiest of counts.toSorted((a, b) => a.count - b.count || byId(a.server, b.server))) {
        if (fullest.count - emptiest.count <= 1) return undefined;
        const job = jobs.find(
            (candidate) =>
                where.get(candidate.jobId) === fullest.server.id &&
                !candidate.movingTo &&
                !moving.has(candidate.jobId) &&
                canTake(candidate, emptiest.server),
        );
        if (job) return { jobId: job.jobId, from: fullest.server.id, to: emptiest.server.id };
    }
    return undefined;
}
