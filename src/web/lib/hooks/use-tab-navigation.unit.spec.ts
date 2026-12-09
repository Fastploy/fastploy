// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { useTabNavigation } from "./use-tab-navigation";

afterEach(cleanup);

it("switches an App's tab in its path, in place, keeping the query and the hash", async () => {
    const routing = createTestRouter("/p-1/e-1/example/overview?logs=d-1#details");
    const { result } = renderHook(() => useTabNavigation(), { wrapper: routing.wrapper });
    expect(result.current[0]).toBe("overview");
    await act(async () => result.current[1]("settings"));
    expect(result.current[0]).toBe("settings");
    expect(routing.navigate).toHaveBeenCalledExactlyOnceWith({
        href: "/p-1/e-1/example/settings?logs=d-1#details",
        replace: true,
        resetScroll: false,
    });
    await act(async () => result.current[1]("settings"));
    expect(routing.navigate).toHaveBeenCalledTimes(1);
});

it("reads a Stack's tab from its path, and uses the initial tab for a bare one", async () => {
    const routing = createTestRouter("/p-1/e-1/stacks/example");
    const { result } = renderHook(() => useTabNavigation(), { wrapper: routing.wrapper });
    expect(result.current[0]).toBe("overview");
    await act(async () => result.current[1]("plan"));
    expect(routing.path()).toBe("/p-1/e-1/stacks/example/plan");
    expect(result.current[0]).toBe("plan");
});

it("keeps another page's tab in the query", async () => {
    const routing = createTestRouter("/compute/c-1?tabName=servers&filter=ready");
    const { result } = renderHook(() => useTabNavigation(), { wrapper: routing.wrapper });
    expect(result.current[0]).toBe("servers");
    await act(async () => result.current[1]("updates"));
    expect(routing.path()).toBe("/compute/c-1?tabName=updates&filter=ready");
});
