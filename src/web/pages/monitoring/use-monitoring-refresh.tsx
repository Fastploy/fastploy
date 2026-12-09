import type { InputOf } from "@/shared/api/client";
import type { monitoringContracts } from "@/shared/contracts/app/monitoring";
import { useApiQuery } from "@/web/lib/api/use-api";

type UsageContract =
    | typeof monitoringContracts.getServerUsage
    | typeof monitoringContracts.getAppUsage
    | typeof monitoringContracts.getVolumeUsage;

/**
 * Usage the page reads again every `intervalMs`: metrics are samples, not events. A failed read keeps what is on
 * screen and marks it stale instead of toasting: reads run every few seconds, so a toast per failure would stack up
 * while the Compute is away.
 */
export function useMonitoringRefresh<C extends UsageContract>(
    contract: C,
    computeId: string | undefined,
    intervalMs: number,
) {
    const query = useApiQuery(contract, { query: { computeId } } as InputOf<C>, { refetchInterval: intervalMs });
    return { data: query.data, stale: query.isError && query.data !== undefined, loading: query.isPending };
}

/** The quiet mark beside a section whose last refresh failed; its numbers are the last ones that loaded. */
export function RefreshNote({ stale }: { stale: boolean }) {
    if (!stale) return null;
    return (
        <span role="status" className="text-copy-13 text-muted-foreground">
            Couldn't refresh
        </span>
    );
}
