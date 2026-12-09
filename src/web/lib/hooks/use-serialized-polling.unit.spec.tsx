// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { useRefreshWhile, useSerializedPolling } from "./use-serialized-polling";

const queryClient = new QueryClient();
const invalidate = vi.spyOn(queryClient, "invalidateQueries");
const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

let hidden = false;
function setHidden(value: boolean) {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
}

describe("useSerializedPolling", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        hidden = false;
        Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    });
    afterEach(() => vi.useRealTimers());

    it("skips its turns in a hidden tab and polls as soon as the tab is shown", async () => {
        const callback = vi.fn().mockResolvedValue(undefined);
        const view = renderHook(() => useSerializedPolling(callback, 1_000));
        act(() => setHidden(true));
        await act(async () => vi.advanceTimersByTimeAsync(5_000));
        expect(callback).not.toHaveBeenCalled();

        await act(async () => setHidden(false));
        expect(callback).toHaveBeenCalledTimes(1);
        await act(async () => vi.advanceTimersByTimeAsync(1_000));
        expect(callback).toHaveBeenCalledTimes(2);

        view.unmount();
        act(() => setHidden(false));
        expect(callback).toHaveBeenCalledTimes(2);
    });

    it("refreshes the page only while enabled", async () => {
        const view = renderHook(({ enabled }) => useRefreshWhile(enabled, 1_000), {
            initialProps: { enabled: true },
            wrapper,
        });
        await act(async () => vi.advanceTimersByTimeAsync(2_000));
        expect(invalidate).toHaveBeenCalledTimes(2);
        view.rerender({ enabled: false });
        await act(async () => vi.advanceTimersByTimeAsync(5_000));
        expect(invalidate).toHaveBeenCalledTimes(2);
    });

    it("waits for the active request before scheduling another poll", async () => {
        let resolveRequest: (() => void) | undefined;
        const callback = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    resolveRequest = resolve;
                }),
        );
        renderHook(() => useSerializedPolling(callback, 1_000, true));

        expect(callback).toHaveBeenCalledTimes(1);
        await act(async () => vi.advanceTimersByTime(10_000));
        expect(callback).toHaveBeenCalledTimes(1);

        await act(async () => resolveRequest?.());
        await act(async () => vi.advanceTimersByTime(999));
        expect(callback).toHaveBeenCalledTimes(1);
        await act(async () => vi.advanceTimersByTime(1));
        expect(callback).toHaveBeenCalledTimes(2);
    });
    it("handles a rejected poll and retries without an unhandled rejection", async () => {
        const error = new Error("network lost");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const callback = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined);
        const view = renderHook(() => useSerializedPolling(callback, 1_000, true));
        await act(async () => {});
        expect(warn).toHaveBeenCalledWith("Background refresh failed; retrying.", error);
        await act(async () => vi.advanceTimersByTimeAsync(1_000));
        expect(callback).toHaveBeenCalledTimes(2);
        view.unmount();
        await act(async () => vi.advanceTimersByTimeAsync(2_000));
        expect(callback).toHaveBeenCalledTimes(2);
        warn.mockRestore();
    });
});
