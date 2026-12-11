import { Constants } from "@/shared/utils/constants";

const MEGABYTE = 1_000_000;

export type BuildQueueServer = {
    id: string;
    name: string;
    roles: readonly string[];
    status: string;
    connected: boolean;
    schedulable: boolean;
    capabilities: readonly string[];
    memoryBytes: number | null;
    sealingPublicKey: string | null;
    claimedBytes: number;
};

/** MB and millicores. */
type BuildBudget = { memoryLimit: number; cpuLimit: number; cpuReservation: number };

/** Of the Server that builds and the one that runs the Compute's registry, whose proxy checks the build's credential. */
export const BUILD_CAPABILITY = "builds.scoped";

const ready = (server: BuildQueueServer) =>
    server.status === "ACTIVE" &&
    server.connected &&
    server.capabilities.includes(BUILD_CAPABILITY) &&
    !!server.sealingPublicKey;

const isBuildServer = (server: BuildQueueServer) => server.roles.includes("build");

function mostFree(servers: BuildQueueServer[]) {
    const free = (server: BuildQueueServer) => (server.memoryBytes ?? 0) - server.claimedBytes;
    return servers.toSorted((a, b) => free(b) - free(a) || a.name.localeCompare(b.name))[0];
}

/**
 * `setting` is BUILD_SERVER: a Server's name runs builds there, and `automatic` uses the Server with the most free
 * memory. Unset, each Build Server runs one build at a time, else the Server open to Apps with the most free memory
 * does. `busy` lists each Server once per build it runs.
 */
export function buildServerFor(
    servers: readonly BuildQueueServer[],
    busy: readonly string[],
    setting: string | null,
): BuildQueueServer | undefined {
    const open = servers.filter(ready);
    if (setting && setting !== Constants.BUILD_SERVER_AUTOMATIC_VALUE) {
        const pinned = open.find((server) => server.name === setting);
        return pinned && !busy.includes(pinned.id) ? pinned : undefined;
    }
    if (!setting && servers.some(isBuildServer))
        return mostFree(open.filter((server) => isBuildServer(server) && !busy.includes(server.id)));
    if (busy.length > 0) return undefined;
    return mostFree(
        open.filter((server) => server.schedulable && (server.roles.includes("general") || isBuildServer(server))),
    );
}

/** A Build Server runs no Apps, so it gives a build everything, with the reservation only. */
export function buildResources(budget: BuildBudget, buildServer: boolean) {
    return {
        cpuLimitMillis: buildServer ? null : budget.cpuLimit,
        cpuReservationMillis: budget.cpuReservation,
        memoryLimitBytes: buildServer ? null : budget.memoryLimit * MEGABYTE,
    };
}
