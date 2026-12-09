// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { useElapsedSeconds } from "./use-elapsed-seconds";

describe("useElapsedSeconds", () => {
    beforeEach(() => vi.useFakeTimers({ now: new Date("2026-09-13T12:00:10Z") }));
    afterEach(() => vi.useRealTimers());

    it("counts from the start and ticks while running, even when the start is a fresh Date each render", () => {
        const { result, rerender } = renderHook(({ at }) => useElapsedSeconds(at), {
            initialProps: { at: new Date("2026-09-13T12:00:00Z") },
        });
        expect(result.current).toBe(10);
        rerender({ at: new Date("2026-09-13T12:00:00Z") });
        act(() => {
            vi.advanceTimersByTime(2000);
        });
        expect(result.current).toBe(12);
    });

    it("stays undefined without a start, and never goes negative for a start in the future", () => {
        expect(renderHook(() => useElapsedSeconds(undefined)).result.current).toBeUndefined();
        expect(renderHook(() => useElapsedSeconds("2026-09-13T12:05:00Z")).result.current).toBe(0);
    });
});
