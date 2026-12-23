import { useQueries } from "@tanstack/react-query";
import { useState } from "react";
import type { MetricRange } from "@/shared/model/metrics.model";

/** One read, as `apiQuery` gives it. */
type Read = { queryKey: readonly unknown[]; queryFn: (context: { signal?: AbortSignal }) => Promise<unknown> };

const answered = (results: { isPending: boolean }[]) => results.every(({ isPending }) => !isPending);

/** How long after a read failed a chart that mounts on it shows the failure rather than reading it again. */
const JUST_FAILED_MS = 5_000;

/**
 * `useShownRange` may have watched a read fail just before the chart shows its range: the chart says so and offers to
 * try again rather than reading it once more first. A chart opened later reads again.
 */
export const retryUnlessJustFailed = ({ state }: { state: { errorUpdatedAt: number } }) =>
    Date.now() - state.errorUpdatedAt > JUST_FAILED_MS;

/**
 * The range charts draw while another is picked: they keep the one on screen until every read the picked one needs has
 * answered or failed, so picking a range never empties them. One already in the cache shows at once.
 */
export function useShownRange(picked: MetricRange, readsOf: (range: MetricRange) => Read[]) {
    const [shown, setShown] = useState(picked);
    const ready = useQueries({ queries: shown === picked ? [] : readsOf(picked), combine: answered });
    if (shown === picked || !ready) return { range: shown, loading: shown !== picked };
    setShown(picked);
    return { range: picked, loading: false };
}
