import {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    RouterContextProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { parseSearch, stringifySearch } from "@/web/router-search";

/**
 * The shapes of the dashboard's Project routes (`src/web/router.tsx`), without their pages, so a spec's hooks read a
 * Project route's IDs from its path as on a page; a few of the static routes that rank before them.
 */
const ROUTE_SHAPES = [
    "auth/$page",
    "compute/$computeId",
    "dev/reference/$screen",
    "docs/$slug",
    "operator/$page",
    "settings/$page",
    "variable-requests/$requestId",
    "$projectId",
    "$projectId/$environmentId",
    "$projectId/$environmentId/$appId",
    "$projectId/$environmentId/$appId/$tab",
    "$projectId/$environmentId/stacks/$stackId",
    "$projectId/$environmentId/stacks/$stackId/$tab",
];

/**
 * A router for a component spec, at `url`: `wrapper` gives the component the router's context, so its links, hooks
 * and navigations work as on a page, and `navigate` records each navigation it asks for. `path()` is where it went.
 */
export function createTestRouter(url = "/") {
    const rootRoute = createRootRoute();
    const routeTree = rootRoute.addChildren(
        ROUTE_SHAPES.map((path) => createRoute({ getParentRoute: () => rootRoute, path })),
    );
    const router = createRouter({
        routeTree,
        history: createMemoryHistory({ initialEntries: [url] }),
        parseSearch,
        stringifySearch,
    });
    const navigate = vi.spyOn(router, "navigate");
    const wrapper = ({ children }: { children: ReactNode }) => (
        <RouterContextProvider router={router}>{children}</RouterContextProvider>
    );
    return { router, navigate, wrapper, path: () => router.state.location.href };
}
