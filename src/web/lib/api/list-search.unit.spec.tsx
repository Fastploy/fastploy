import { act, renderHook } from "@testing-library/react";
import * as z from "zod";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { useListSearch } from "./list-search";

const deploymentSearch = z.object({
    status: z.enum(["RUNNING", "FAILED", "SUCCEEDED"]).optional(),
    since: z.coerce.date().optional(),
    q: z.string().optional(),
    services: z.array(z.string()).default([]),
});

const listAt = (search: string) => {
    const routing = createTestRouter(`/deployments${search}`);
    routing.navigate.mockResolvedValue(undefined);
    return routing;
};

describe("useListSearch", () => {
    it("reads the list's typed filters from the address", () => {
        const routing = listAt("?status=FAILED&since=2026-11-24&q=web&services=api&services=worker");
        const { result } = renderHook(() => useListSearch(deploymentSearch), { wrapper: routing.wrapper });
        expect(result.current[0]).toEqual({
            status: "FAILED",
            since: new Date("2026-11-24"),
            q: "web",
            services: ["api", "worker"],
        });
    });

    it("drops a value its schema refuses and keeps the others, so a stale link still opens", () => {
        const routing = listAt("?status=PAUSED&q=web&since=someday");
        const { result } = renderHook(() => useListSearch(deploymentSearch), { wrapper: routing.wrapper });
        expect(result.current[0]).toEqual({ q: "web", services: [] });
    });

    it("writes changed filters to the address in place, keeping the others and removing cleared ones", () => {
        const routing = listAt("?q=web&status=FAILED&tab=history");
        const { result } = renderHook(() => useListSearch(deploymentSearch), { wrapper: routing.wrapper });
        act(() => result.current[1]({ status: undefined, services: ["api", "worker"], q: "shop" }));
        expect(routing.navigate).toHaveBeenCalledWith({
            href: "/deployments?q=shop&tab=history&services=api&services=worker",
            replace: true,
            resetScroll: false,
        });
        act(() => result.current[1]({ q: "", services: [] }));
        expect(routing.navigate).toHaveBeenLastCalledWith({
            href: "/deployments?status=FAILED&tab=history",
            replace: true,
            resetScroll: false,
        });
    });
});
