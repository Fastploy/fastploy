import { keepPreviousData } from "@tanstack/react-query";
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
 * while the Compute is away; `failed` is set only while there is nothing to keep. Another Compute keeps the last one's answer on screen until its own arrives, so the
 * sections don't empty and refill.
 */
export function useMonitoringRefresh<C extends UsageContract>(
    contract: C,
    computeId: string | undefined,
    intervalMs: number,
) {
    const query = useApiQuery(contract, { query: { computeId } } as InputOf<C>, {
        refetchInterval: intervalMs,
        placeholderData: keepPreviousData,
    });
    return {
        data: query.data,
        stale: query.isError && query.data !== undefined,
        failed: query.isLoadingError ? { error: query.error } : undefined,
        retry: query.refetch,
    };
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
