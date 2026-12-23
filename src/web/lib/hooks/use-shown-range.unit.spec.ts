// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import type { MetricRange } from "@/shared/model/metrics.model";
import { retryUnlessJustFailed, useShownRange } from "./use-shown-range";

it("keeps the range on screen until the picked one's reads answered or failed, and shows a cached one at once", async () => {
    const api = createTestApi();
    const answers = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    const read = (name: string, range: MetricRange) => ({
        queryKey: [name, range],
        queryFn: () => new Promise<unknown>((resolve, reject) => answers.set(`${name} ${range}`, { resolve, reject })),
    });
    const readsOf = (range: MetricRange) => [read("history", range), read("lines", range)];
    const { result, rerender } = renderHook(({ picked }: { picked: MetricRange }) => useShownRange(picked, readsOf), {
        initialProps: { picked: "1h" },
        wrapper: api.wrapper,
    });
    expect(result.current).toEqual({ range: "1h", loading: false });
    // The chart reads the range it shows; the hook reads only another one that is picked.
    expect(answers.size).toBe(0);

    rerender({ picked: "7d" });
    await waitFor(() => expect(answers.size).toBe(2));
    await act(async () => answers.get("history 7d")?.resolve([]));
    expect(result.current).toEqual({ range: "1h", loading: true });
    await act(async () => answers.get("lines 7d")?.reject(new Error("unreachable")));
    await waitFor(() => expect(result.current).toEqual({ range: "7d", loading: false }));

    for (const { queryKey } of readsOf("24h")) api.queryClient.setQueryData(queryKey, []);
    rerender({ picked: "24h" });
    expect(result.current).toEqual({ range: "24h", loading: false });
});

it("shows a failure from just now without reading again, and reads again for a chart opened later", () => {
    const failed = (ago: number) => retryUnlessJustFailed({ state: { errorUpdatedAt: Date.now() - ago } });
    expect(failed(100)).toBe(false);
    expect(failed(30_000)).toBe(true);
});
