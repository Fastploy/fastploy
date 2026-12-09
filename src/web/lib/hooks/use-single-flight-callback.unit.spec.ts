// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { useSingleFlightCallback } from "./use-single-flight-callback";

describe("useSingleFlightCallback", () => {
    it("shares an active request and allows the next request after completion", async () => {
        let resolveRequest: (() => void) | undefined;
        const callback = vi.fn(
            () =>
                new Promise<void>((resolve) => {
                    resolveRequest = resolve;
                }),
        );
        const { result } = renderHook(() => useSingleFlightCallback(callback));

        const first = result.current();
        const second = result.current();
        expect(second).toBe(first);
        expect(callback).toHaveBeenCalledTimes(1);

        await act(async () => resolveRequest?.());
        void result.current();
        expect(callback).toHaveBeenCalledTimes(2);
    });
});
