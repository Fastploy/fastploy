// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { useReplicaLogStream } from "./use-replica-log-stream";

afterEach(() => vi.unstubAllGlobals());

it("owns each reader across replica switches and cancels on unmount", async () => {
    const cancels = [vi.fn(), vi.fn()];
    const signals: AbortSignal[] = [];
    let index = 0;
    vi.stubGlobal(
        "fetch",
        vi.fn((_url, init: RequestInit) => {
            if (init.signal) signals.push(init.signal);
            const cancel = cancels[index++];
            return Promise.resolve(new Response(new ReadableStream<Uint8Array>({ cancel })));
        }),
    );
    const { result, rerender, unmount } = renderHook(
        ({ replicaId }) => useReplicaLogStream({ replicaId, lineCount: 100 }),
        { initialProps: { replicaId: "first" } },
    );
    await waitFor(() => expect(result.current.isConnected).toBe(true));
    rerender({ replicaId: "second" });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(cancels[0]).toHaveBeenCalledTimes(1);
    await act(async () => unmount());
    expect(cancels[1]).toHaveBeenCalledTimes(1);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
});
