import type { ApiClient } from "@/shared/api/client";
import { createQueryClient } from "./lib/api/query-client";
import { SignInForm } from "./lib/api/sign-in-form";
import { router } from "./router";

/** The route a path opens, and the IDs it names. */
function routeOf(path: string) {
    const [, params, route] = router.getMatchedRoutes(path);
    return { route: route?.id, params: { ...params } };
}

describe("the dashboard's routes", () => {
    it("ranks static top-level routes before a Project's", () => {
        expect(routeOf("/compute").route).toBe("/compute");
        expect(routeOf("/settings/account").route).toBe("/settings/account");
        expect(routeOf("/deployments").route).toBe("/deployments");
        expect(routeOf("/compute/c-1").route).toBe("/compute/$computeId");
        expect(routeOf("/dev/reference/canvas").route).toBe("/dev/reference/$screen");
        expect(routeOf("/operator/users/u-1").route).toBe("/operator/console/users/$userId");
    });

    it("opens a Project, an Environment's canvas and an App by their IDs", () => {
        expect(routeOf("/p-1")).toEqual({ route: "/$projectId", params: { projectId: "p-1" } });
        expect(routeOf("/p-1/e-1")).toEqual({
            route: "/$projectId/$environmentId",
            params: { projectId: "p-1", environmentId: "e-1" },
        });
        expect(routeOf("/p-1/e-1/a-1/settings")).toEqual({
            route: "/$projectId/$environmentId/$appId/$tab",
            params: { projectId: "p-1", environmentId: "e-1", appId: "a-1", tab: "settings" },
        });
        expect(routeOf("/p-1/e-1/a-1").route).toBe("/$projectId/$environmentId/$appId");
    });

    it("opens a Stack under stacks, before an App's tab", () => {
        expect(routeOf("/p-1/e-1/stacks/s-1")).toEqual({
            route: "/$projectId/$environmentId/stacks/$stackId",
            params: { projectId: "p-1", environmentId: "e-1", stackId: "s-1" },
        });
        expect(routeOf("/p-1/e-1/stacks/s-1/plan").params).toEqual({
            projectId: "p-1",
            environmentId: "e-1",
            stackId: "s-1",
            tab: "plan",
        });
    });

    it("loads each page's code with its first reads, before the page shows", () => {
        for (const path of ["/projects", "/deployments", "/compute/c-1", "/settings/account", "/operator/users/u-1"]) {
            const route = router.routesById[routeOf(path).route as keyof typeof router.routesById];
            expect(route.options.loader, path).toBeTypeOf("function");
        }
        expect(router.routesById["/$projectId/$environmentId"].options.loader).toBeTypeOf("function");
    });

    it("reads an App with its route, as a hover on its card or a link to it does", async () => {
        const queryClient = createQueryClient({ onProblem: () => undefined });
        const call = vi.fn(async (contract: { path: string }) => contract.path);
        const clients = { queryClient, client: { call } as unknown as ApiClient };
        const context = { context: { clients }, params: { appId: "a-1", tab: "settings" }, deps: { search: {} } };
        for (const id of ["/$projectId/$environmentId/$appId", "/$projectId/$environmentId/$appId/$tab"] as const) {
            const loader = router.routesById[id].options.loader as unknown as (context: unknown) => Promise<void>;
            await loader({ ...context, cause: "preload", location: { pathname: "/p-1/e-1/a-1" } });
        }
        // Both routes read the same App, so the second finds the first one's answers.
        expect(call.mock.calls.map(([contract]) => contract.path)).toEqual(["/apps/:appId", "/apps/:appId/settings"]);
    });

    it("keeps the frame while a page loads or fails: only the page area shows it", () => {
        expect(router.options.defaultPreload).toBe("intent");
        // TanStack Query decides what is fresh, so every hover or navigation asks the loader.
        expect(router.options.defaultPreloadStaleTime).toBe(0);
        expect(router.options.defaultPendingComponent).toBeDefined();
        expect(router.options.defaultErrorComponent).toBeDefined();
        expect(router.routesById.__root__.options.pendingComponent).toBeUndefined();
    });

    it("shows a page's not-found inside the frame: every route that renders a page catches its own", () => {
        // TanStack catches a not-found thrown while a page renders only at that page's route; anywhere else it falls
        // past the root to TanStack's bare fallback, which replaces the whole app.
        const pages = Object.values(router.routesById).filter((route) => !route.isRoot && route.options.component);
        expect(pages.length).toBeGreaterThan(20);
        for (const route of pages) expect(route.options.notFoundComponent, route.id).toBeDefined();
        expect(router.routesById["/$projectId"].options.notFoundComponent).toBeDefined();
        expect(router.routesById.__root__.options.errorComponent).toBeDefined();
    });

    it("waits for a page only on a switch to it, never on the first load or a change on the page", async () => {
        // The page's code, as a hover would have loaded it already.
        await import("./pages/alerts/page");
        vi.useFakeTimers();
        const queryClient = createQueryClient({ onProblem: () => undefined });
        const clients = {
            queryClient,
            client: { call: () => new Promise(() => undefined) } as unknown as ApiClient,
            onProblem: { current: () => undefined },
        };
        const load = (cause: "preload" | "enter" | "stay", pathname = "/alerts") => {
            let settled = false;
            const loader = router.routesById["/alerts"].options.loader as (context: unknown) => Promise<void>;
            void loader({ context: { clients }, params: {}, deps: { search: {} }, cause, location: { pathname } }).then(
                () => {
                    settled = true;
                },
            );
            return () => settled;
        };
        // Nothing loaded yet, so this is the first load: the frame shows at once.
        const first = load("enter");
        await vi.advanceTimersByTimeAsync(0);
        expect(first()).toBe(true);
        // Once a page shows, a change on it (a tab, a search) shows at once.
        const shown = router.stores.resolvedLocation.get();
        router.stores.resolvedLocation.set({ ...router.state.location, pathname: "/alerts" });
        const stay = load("stay");
        // The same route at another path, such as the next docs page, is a switch: it waits, at most the wait.
        const next = load("stay", "/alerts/other");
        // A hovered link waits for its reads, at most the wait.
        const hovered = load("preload");
        await vi.advanceTimersByTimeAsync(0);
        expect(stay()).toBe(true);
        expect(next()).toBe(false);
        expect(hovered()).toBe(false);
        await vi.advanceTimersByTimeAsync(300);
        expect(next()).toBe(true);
        expect(hovered()).toBe(true);
        router.stores.resolvedLocation.set(shown);
        vi.useRealTimers();
    });

    it("loads the sign-in prompt's form once the first page shows, waiting for no page's code", async () => {
        const preload = vi.spyOn(SignInForm, "preload").mockResolvedValue(undefined);
        vi.useFakeTimers();
        const { location } = router.state;
        router.emit({
            type: "onResolved",
            toLocation: { ...location, pathname: "/auth" },
            pathChanged: true,
            hrefChanged: true,
            hashChanged: false,
        });
        vi.advanceTimersByTime(200);
        expect(preload).not.toHaveBeenCalled();
        router.emit({
            type: "onResolved",
            toLocation: location,
            pathChanged: true,
            hrefChanged: true,
            hashChanged: false,
        });
        expect(preload).not.toHaveBeenCalled();
        // The browser is idle once: the first page's code has only started to load.
        vi.advanceTimersByTime(200);
        expect(preload).toHaveBeenCalledOnce();
        vi.clearAllTimers();
        vi.useRealTimers();
        // The page that started loading, so its import does not outlive the test.
        await import("./pages/page");
    });
});
