import type { LiveChange } from "@/shared/api/live";

const mocks = vi.hoisted(() => ({
    subscribe: vi.fn(),
    stop: vi.fn(),
    listener: undefined as ((change: LiveChange) => void) | undefined,
    reconnected: undefined as (() => void) | undefined,
}));

vi.mock("../utils/live-changes.utils", () => ({
    liveChanges: {
        subscribe: mocks.subscribe.mockImplementation((listener, reconnected) => {
            mocks.listener = listener;
            mocks.reconnected = reconnected;
            return mocks.stop;
        }),
    },
}));

import { liveStatusEventOf, liveStatusEvents } from "./live-status-events.utils";

describe("liveStatusEventOf", () => {
    it("reads an App, a build of it or its Compute again, and nothing else", () => {
        expect(liveStatusEventOf({ topic: "app", id: "app-1" })).toEqual({ appId: "app-1" });
        expect(liveStatusEventOf({ topic: "build", id: "build-1", appId: "app-1" })).toEqual({ appId: "app-1" });
        expect(liveStatusEventOf({ topic: "compute", id: "compute-1" })).toEqual({ computeId: "compute-1" });
        expect(liveStatusEventOf({ topic: "stack", id: "stack-1" })).toBeUndefined();
    });
});

describe("liveStatusEvents", () => {
    it("listens once for every stream, hands each the events, and stops with the last", async () => {
        const first = vi.fn();
        const second = vi.fn().mockRejectedValue(new Error("gone"));
        const firstReconnected = vi.fn();
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const stopFirst = liveStatusEvents.subscribe(first, firstReconnected);
        const stopSecond = liveStatusEvents.subscribe(second);
        expect(mocks.subscribe).toHaveBeenCalledOnce();

        mocks.listener?.({ topic: "app", id: "app-1" });
        mocks.listener?.({ topic: "domain", id: "domain-1", organizationId: "org-1" });
        await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
        expect(first).toHaveBeenCalledExactlyOnceWith({ appId: "app-1" });
        expect(second).toHaveBeenCalledExactlyOnceWith({ appId: "app-1" });

        mocks.reconnected?.();
        expect(firstReconnected).toHaveBeenCalledOnce();

        stopFirst();
        expect(mocks.stop).not.toHaveBeenCalled();
        stopSecond();
        expect(mocks.stop).toHaveBeenCalledOnce();
        // Stopping twice stops nothing more.
        stopSecond();
        expect(mocks.stop).toHaveBeenCalledOnce();
    });
});
