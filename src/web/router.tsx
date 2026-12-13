import {
    createRootRoute,
    createRoute,
    createRouter,
    lazyRouteComponent,
    Outlet,
    useParams,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import PageError from "./pages/error";
import Loading from "./pages/loading";
import NotFound from "./pages/not-found";
import RootLayout from "./root";
import { parseSearch, stringifySearch } from "./router-search";

/*
 * The dashboard's routes. Each page loads with its route; a layout route wraps the pages below it in its frame.
 * Search parameters stay strings, exactly as the URL has them.
 */

type Module<P> = { default: (props: P) => ReactNode };

/** A layout route's frame, loaded with the route. */
const layout = (importer: () => Promise<Module<Record<string, never>>>) => lazyRouteComponent(importer);

const rootRoute = createRootRoute({
    component: RootLayout,
    notFoundComponent: NotFound,
    errorComponent: PageError,
    pendingComponent: Loading,
});

/** A page, loaded with its route; its default export receives the route's path parameters as props. */
function pageRoute<P extends Record<string, string>>(
    parent: Parameters<typeof createRoute>[0]["getParentRoute"],
    path: string,
    importer: () => Promise<Module<P>>,
) {
    const Page = lazyRouteComponent(importer);
    return createRoute({
        getParentRoute: parent,
        path,
        component: function RoutePage() {
            // The route's path names these parameters, so each is there.
            const params = useParams({ strict: false }) as P;
            return <Page {...params} />;
        },
    });
}

const root = () => rootRoute;

const settingsRoute = createRoute({
    getParentRoute: root,
    path: "settings",
    component: layout(() => import("./pages/settings/layout")),
});
const settings = () => settingsRoute;

const docsRoute = createRoute({
    getParentRoute: root,
    path: "docs",
    component: layout(() => import("./pages/docs/layout")),
});
const docs = () => docsRoute;

const operatorConsoleRoute = createRoute({
    getParentRoute: root,
    path: "operator",
    component: Outlet,
});
const operatorConsoleLayout = createRoute({
    getParentRoute: () => operatorConsoleRoute,
    id: "console",
    component: layout(() => import("./pages/operator/console/layout")),
});
const operator = () => operatorConsoleRoute;
const console_ = () => operatorConsoleLayout;

// A Project's routes, by stable IDs: `/$projectId` opens the default Environment, and an Environment's canvas stays
// mounted while its child routes open and close an App, in the canvas's panel or as the App's full page. Static
// top-level routes rank before them.
const environmentPage = layout(() => import("./pages/project/$projectId/page"));
const environmentRoute = createRoute({
    getParentRoute: root,
    path: "$projectId/$environmentId",
    component: environmentPage,
});
const environment = () => environmentRoute;
const stackPage = () => import("./pages/project/stack/$stackId/page");

const routeTree = rootRoute.addChildren([
    pageRoute(root, "/", () => import("./pages/page")),
    pageRoute(root, "accept-invitation", () => import("./pages/accept-invitation/page")),
    pageRoute(root, "alerts", () => import("./pages/alerts/page")),
    pageRoute(root, "auth", () => import("./pages/auth/page")),
    pageRoute(root, "auth/forgot-password", () => import("./pages/auth/forgot-password/page")),
    pageRoute(root, "auth/reset-password", () => import("./pages/auth/reset-password/page")),
    pageRoute(root, "backups", () => import("./pages/backups/page")),
    pageRoute(root, "compute", () => import("./pages/compute/page")),
    pageRoute(root, "compute/$computeId", () => import("./pages/compute/$computeId/page")),
    pageRoute(root, "deployments", () => import("./pages/deployments/page")),
    pageRoute(root, "dev/gallery", () => import("./pages/dev/gallery/page")),
    pageRoute(root, "dev/reference/$screen", () => import("./pages/dev/reference/$screen/page")),
    pageRoute(root, "device", () => import("./pages/device/page")),
    docsRoute.addChildren([
        pageRoute(docs, "/", () => import("./pages/docs/page")),
        pageRoute(docs, "$slug", () => import("./pages/docs/$slug/page")),
    ]),
    pageRoute(root, "domains", () => import("./pages/domains/page")),
    pageRoute(root, "error", () => import("./pages/error/page")),
    pageRoute(root, "monitoring", () => import("./pages/monitoring/page")),
    operatorConsoleRoute.addChildren([
        pageRoute(operator, "accept-invitation", () => import("./pages/operator/accept-invitation/page")),
        pageRoute(operator, "claim", () => import("./pages/operator/claim/page")),
        operatorConsoleLayout.addChildren([
            pageRoute(console_, "/", () => import("./pages/operator/console/page")),
            pageRoute(console_, "audit", () => import("./pages/operator/console/audit/page")),
            pageRoute(console_, "computes", () => import("./pages/operator/console/computes/page")),
            pageRoute(console_, "dependencies", () => import("./pages/operator/console/dependencies/page")),
            pageRoute(console_, "health", () => import("./pages/operator/console/health/page")),
            pageRoute(console_, "maintenance", () => import("./pages/operator/console/maintenance/page")),
            pageRoute(console_, "operations", () => import("./pages/operator/console/operations/page")),
            pageRoute(console_, "organizations", () => import("./pages/operator/console/organizations/page")),
            pageRoute(
                console_,
                "organizations/$organizationId",
                () => import("./pages/operator/console/organizations/$organizationId/page"),
            ),
            pageRoute(console_, "settings", () => import("./pages/operator/console/settings/page")),
            pageRoute(console_, "team", () => import("./pages/operator/console/team/page")),
            pageRoute(console_, "users", () => import("./pages/operator/console/users/page")),
            pageRoute(console_, "users/$userId", () => import("./pages/operator/console/users/$userId/page")),
        ]),
    ]),
    pageRoute(root, "projects", () => import("./pages/projects/page")),
    pageRoute(root, "route-auth", () => import("./pages/route-auth/page")),
    settingsRoute.addChildren([
        pageRoute(settings, "/", () => import("./pages/settings/page")),
        pageRoute(settings, "account", () => import("./pages/settings/account/page")),
        pageRoute(settings, "api-keys", () => import("./pages/settings/api-keys/page")),
        pageRoute(settings, "cli", () => import("./pages/settings/cli/page")),
        pageRoute(settings, "general", () => import("./pages/settings/general/page")),
        pageRoute(settings, "integrations", () => import("./pages/settings/integrations/page")),
        pageRoute(settings, "notifications", () => import("./pages/settings/notifications/page")),
        pageRoute(settings, "team", () => import("./pages/settings/team/page")),
    ]),
    pageRoute(root, "unauthorized", () => import("./pages/unauthorized/page")),
    pageRoute(root, "variable-requests/$requestId", () => import("./pages/variable-requests/$requestId/page")),
    createRoute({ getParentRoute: root, path: "$projectId", component: environmentPage }),
    environmentRoute.addChildren([
        createRoute({ getParentRoute: environment, path: "$appId" }),
        createRoute({ getParentRoute: environment, path: "$appId/$tab" }),
    ]),
    pageRoute(root, "$projectId/$environmentId/stacks/$stackId", stackPage),
    pageRoute(root, "$projectId/$environmentId/stacks/$stackId/$tab", stackPage),
]);

export const router = createRouter({
    routeTree,
    parseSearch,
    stringifySearch,
    defaultPreload: "intent",
    scrollRestoration: true,
});
