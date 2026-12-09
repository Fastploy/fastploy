// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { useAsyncOptions } from "./use-async-options";

describe("useAsyncOptions", () => {
    afterEach(cleanup);
    it("retains options while loading and resets errors after a successful retry", async () => {
        const { result, rerender } = renderHook(() => useAsyncOptions<string>("Lookup failed"));
        const load = result.current.load;
        rerender();
        expect(result.current.load).toBe(load);
        await act(async () => {
            await result.current.load(async () => ["main"]);
        });
        expect(result.current.state).toEqual({ status: "ready", items: ["main"], error: null });
        let release: (items: string[]) => void = () => {};
        const pending = new Promise<string[]>((resolve) => {
            release = resolve;
        });
        let task: Promise<string[] | undefined> | undefined;
        act(() => {
            task = result.current.load(() => pending);
        });
        expect(result.current.state).toEqual({ status: "loading", items: ["main"], error: null });
        await act(async () => {
            release(["develop"]);
            await task;
        });
        await act(async () => {
            expect(
                await result.current.load(async () => {
                    throw new Error("Access denied");
                }),
            ).toBeUndefined();
        });
        expect(result.current.state).toEqual({ status: "error", items: [], error: "Access denied" });
        await act(async () => {
            await result.current.load(async () => undefined);
        });
        expect(result.current.state).toEqual({ status: "ready", items: [], error: null });
    });
});

it("ignores older lookup results and invalidates requests when the source selection changes", async () => {
    const { result, unmount } = renderHook(() => useAsyncOptions<string>("Lookup failed"));
    let finishOld: (items: string[]) => void = () => {};
    const oldLookup = new Promise<string[]>((resolve) => {
        finishOld = resolve;
    });
    let first: Promise<string[] | undefined> | undefined;
    act(() => {
        first = result.current.load(() => oldLookup);
    });
    await act(async () => {
        await result.current.load(async () => ["new-repository"]);
    });
    await act(async () => {
        finishOld(["old-repository"]);
        expect(await first).toBeUndefined();
    });
    expect(result.current.state.items).toEqual(["new-repository"]);

    let finishReset: (items: string[]) => void = () => {};
    const resetLookup = new Promise<string[]>((resolve) => {
        finishReset = resolve;
    });
    let second: Promise<string[] | undefined> | undefined;
    act(() => {
        second = result.current.load(() => resetLookup);
    });
    act(() => result.current.setState({ status: "ready", items: [], error: null }));
    await act(async () => {
        finishReset(["stale-branch"]);
        expect(await second).toBeUndefined();
    });
    expect(result.current.state).toEqual({ status: "ready", items: [], error: null });
    unmount();
});
