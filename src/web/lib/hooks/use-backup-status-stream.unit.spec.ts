// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { stubEventSource } from "@/__tests__/fake-event-source";
import { useBackupStatusStream } from "./use-backup-status-stream";

let hidden = false;
beforeEach(() => {
    hidden = false;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
});
afterEach(() => vi.unstubAllGlobals());

function setHidden(value: boolean) {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
}

it("replaces rows from backup updates and closes the stream on unmount", () => {
    const sources = stubEventSource();
    const { result, unmount } = renderHook(() => useBackupStatusStream([]));
    act(() => sources[0].emit([{ id: "policy" }]));
    expect(result.current).toEqual([{ id: "policy" }]);
    unmount();
    expect(sources[0].closed).toBe(true);
});

it("closes the stream while the tab is hidden and opens a new one when it is shown", () => {
    const sources = stubEventSource();
    const { result } = renderHook(() => useBackupStatusStream([]));
    act(() => setHidden(true));
    expect(sources[0].closed).toBe(true);
    expect(sources).toHaveLength(1);
    act(() => setHidden(false));
    expect(sources).toHaveLength(2);
    act(() => sources[1].emit([{ id: "fresh" }]));
    expect(result.current).toEqual([{ id: "fresh" }]);
});
