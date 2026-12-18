import { keepPreviousData, useQueries } from "@tanstack/react-query";
import type { OutputOf } from "@/shared/api/client";
import { computeContracts } from "@/shared/contracts/app/compute";
import { formatBytes, formatCores } from "@/shared/format/number";
import { useApiContext } from "@/web/lib/api/api-provider";
import { apiQuery } from "@/web/lib/api/api-queries";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { type ServerFacts, type ServerState, serverKey } from "./monitoring.utils";

/** A Server going quiet shows within the time the Apps read again. */
const STATES_REFRESH_MS = 10_000;

type ComputePage = OutputOf<typeof computeContracts.getCompute>;
type ComputeServer = NonNullable<ComputePage["servers"]>[number];

type KnownServer = ServerFacts & { name: string; computeId: string; computeName: string };

/** The Server's state in the Compute page's words: connected is Online, else the failure detector's Lost, else Offline. */
function stateOf(server: ComputeServer): ServerState {
    if (server.connected) return "online";
    return server.lost ? "lost" : "offline";
}

function sizeOf(server: ComputeServer) {
    if (server.cpuMillis === null || server.memoryBytes === null) return undefined;
    return `${formatCores(server.cpuMillis / 1000)} · ${formatBytes(server.memoryBytes)}`;
}

/** Every Server the Compute pages list, by Compute and name; a Compute that can't answer lists none. */
function knownServers(results: { data?: ComputePage; isPending: boolean }[]) {
    const known = new Map<string, KnownServer>();
    for (const { data } of results) {
        for (const server of data?.servers ?? []) {
            const at = { computeId: data?.compute.id ?? "", name: server.name };
            known.set(serverKey(at), {
                ...at,
                computeName: data?.compute.name ?? "",
                state: stateOf(server),
                size: sizeOf(server),
            });
        }
    }
    return { known, loaded: results.every((result) => !result.isPending) };
}

/**
 * Each Server's state for an admin, read from the page of each Compute in view, the reads the Compute page makes.
 * Members can't read those pages, so `shown` is false and the table has no Status column. Switching the Compute
 * keeps the last answer until the new one arrives, so the column doesn't blink. `computeIds` is unset while the
 * Compute list loads; `settled` holds until the person's access, that list and the pages it needs have answered.
 */
export function useServerStates(computeIds: string[] | undefined) {
    const { client } = useApiContext();
    const { permissions } = usePermissions();
    const shown = permissions?.can.manageOrganization === true;
    const { known, loaded } = useQueries({
        queries: (shown ? (computeIds ?? []) : []).map((computeId) => ({
            ...apiQuery(client, computeContracts.getCompute, { params: { computeId } }),
            placeholderData: keepPreviousData,
            refetchInterval: STATES_REFRESH_MS,
        })),
        combine: knownServers,
    });
    const settled = permissions !== undefined && computeIds !== undefined && (!shown || loaded);
    return { shown, known: shown ? known : undefined, loaded, settled };
}
