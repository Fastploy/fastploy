import {
    createRootRouteWithContext,
    createRoute,
    createRouter,
    lazyRouteComponent,
    Outlet,
    type StaticDataRouteOption,
    useParams,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { appContracts as api } from "@/shared/contracts/app";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { PAGE_SCROLL_ID } from "./components/custom/page-viewport";
import { createDashboardClients, type DashboardClients } from "./lib/api/dashboard-clients";
import { type PageRead, read, readIfAllowed, readPages, readQuery, startPageData } from "./lib/api/page-data";
import { SignInForm } from "./lib/api/sign-in-form";
import { LOAD_MORE_STEP } from "./lib/utils/list-limit.utils";
import { docsMarkdownQuery } from "./pages/docs/docs-pages";
import PageError from "./pages/error";
import Loading from "./pages/loading";
import NotFound from "./pages/not-found";
import RootLayout from "./root";
import { parseSearch, stringifySearch } from "./router-search";

/*
 * The dashboard's routes. Each page loads with its route; a layout route wraps the pages below it in its frame.
 * Search parameters stay strings, exactly as the URL has them. A page's loader starts the reads it shows first
 * (`page-data.ts`), on hover or focus of a link to it and on navigation; while a page loads, the frame stays and only
 * the page area shows the loading state or, if the page fails, the error.
 */

type Module<P> = { default: (props: P) => ReactNode };

/** A layout route's frame, loaded with the route. */
const layout = (importer: () => Promise<Module<Record<string, never>>>) => lazyRouteComponent(importer);

type RouterContext = { clients: DashboardClients };

/** Where a page is: its path parameters and the search parameters of its URL. */
type PageMatch<P> = { params: P; search: Record<string, string | undefined> };

/** What a page reads first, so its route's loader can start those reads (`page-data.ts`). */
type PageReads<P> = (match: PageMatch<P>) => PageRead[];

const rootRoute = createRootRouteWithContext<RouterContext>()({
    component: RootLayout,
    notFoundComponent: NotFound,
    errorComponent: PageError,
});

/**
 * A page that finds nothing, such as an unknown Project or Environment, throws `notFound()`, and its own route shows
 * that in the page area, inside the frame. TanStack catches a not-found thrown while a page renders only at the route
 * that threw it: a route without its own not-found page passes it past the root to TanStack's bare fallback, which
 * replaces the whole app.
 */
const notFoundHere = { notFoundComponent: NotFound };

/**
 * A loader that loads a page's code and starts its first reads together. A switch to the page waits for both (the
 * reads at most `page-data.ts`'s wait), so the page renders once, rather than suspending on its code; the first load
 * shows the frame and the page's own loading state at once.
 */
function loads<P>(reads: PageReads<P> = () => [], code?: () => Promise<unknown> | undefined) {
    return {
        loaderDeps: ({ search }: { search: Record<string, string | undefined> }) => ({ search }),
        loader: async ({
            context,
            params,
            deps,
            cause,
            location,
        }: {
            context: RouterContext;
            params: unknown;
            deps: { search: Record<string, string | undefined> };
            cause: "preload" | "enter" | "stay";
            location: { pathname: string };
        }) => {
            // The first load leaves the page to load itself: starting its reads early only competes with the frame's
            // and the page's own requests for the browser's connections, and shows the page later.
            if (cause === "enter" && router.state.resolvedLocation === undefined) return;
            const ready = Promise.all([
                code?.(),
                startPageData(context.clients, reads({ params: params as P, search: deps.search })),
            ]);
            // A change on the page on screen (a tab, a search) shows at once; a switch to another page, or a hovered
            // link to one, waits. TanStack calls a route that stays matched with other params, such as the next docs
            // page or Environment, a stay too, so only a path that is unchanged counts as the same page.
            const samePage = cause === "stay" && location.pathname === router.state.resolvedLocation?.pathname;
            if (samePage) CatchUtils.detach(ready, "Loading the page");
            else await ready;
        },
    };
}

declare module "@tanstack/react-router" {
    interface StaticDataRouteOption {
        /** The page fills the whole panel, like a Project's canvas, instead of sitting in the page column. */
        fullPanel?: boolean;
        /** The page stands alone, outside the frame, signed in or not: sign-in, a CLI login, an invitation. */
        standalone?: boolean;
        /** A Platform console page: the console's wider page column (design-console.css). */
        console?: boolean;
    }
}

/** The sidebar's pages, by path: their code loads ahead of a switch to one (`warmFramePages`). */
const FRAME_PAGES = new Set(["/", "projects", "deployments", "monitoring", "alerts", "compute", "domains", "backups"]);
const framePageCode: Array<() => Promise<unknown> | undefined> = [];

/** A page, loaded with its route; its default export receives the route's path parameters as props. */
function pageRoute<P extends Record<string, string>>(
    parent: Parameters<typeof createRoute>[0]["getParentRoute"],
    path: string,
    importer: () => Promise<Module<P>>,
    reads?: PageReads<P>,
    staticData: StaticDataRouteOption = {},
) {
    const Page = lazyRouteComponent(importer);
    if (parent === root && FRAME_PAGES.has(path) && Page.preload) framePageCode.push(Page.preload);
    return createRoute({
        getParentRoute: parent,
        path,
        staticData,
        ...loads(reads, Page.preload),
        ...notFoundHere,
        component: function RoutePage() {
            // The route's path names these parameters, so each is there.
            const params = useParams({ strict: false }) as P;
            return <Page {...params} />;
        },
    });
}

const root = () => rootRoute;
/** A page outside the frame (`standalone`). */
const alone: StaticDataRouteOption = { standalone: true };

const settingsRoute = createRoute({
    getParentRoute: root,
    path: "settings",
    component: layout(() => import("./pages/settings/layout")),
    ...notFoundHere,
});
const settings = () => settingsRoute;

const docsRoute = createRoute({
    getParentRoute: root,
    path: "docs",
    component: layout(() => import("./pages/docs/layout")),
    ...notFoundHere,
});
const docs = () => docsRoute;

const operatorConsoleRoute = createRoute({
    getParentRoute: root,
    path: "operator",
    component: Outlet,
    staticData: { console: true },
    ...notFoundHere,
});
const operatorConsoleLayout = createRoute({
    getParentRoute: () => operatorConsoleRoute,
    id: "console",
    component: layout(() => import("./pages/operator/console/layout")),
    ...notFoundHere,
});
/** A console read, only for someone with a platform role. */
const readAsOperator: typeof read = (contract, input) => readIfAllowed("operator", read(contract, input));
const operator = () => operatorConsoleRoute;
const console_ = () => operatorConsoleLayout;

// A Project's routes, by stable IDs: `/$projectId` opens the default Environment, and an Environment's canvas stays
// mounted while its child routes open and close an App, in the canvas's panel or as the App's full page. Static
// top-level routes rank before them.
const environmentPage = layout(() => import("./pages/project/$projectId/page"));
/** An Environment's canvas, of the Environment the path names or the Project's default one. */
const canvasReads: PageReads<{ projectId: string; environmentId?: string }> = ({ params }) => [
    read(api.getProjectCanvas, {
        params: { projectId: params.projectId },
        query: params.environmentId ? { environmentId: params.environmentId } : {},
    }),
    // The trail's Project switcher.
    read(api.listProjectNames),
];
/** The canvas's code and its graph's, which loads apart (project-overview.tsx): a switch waits for both, then draws once. */
const canvasCode = () =>
    Promise.all([environmentPage.preload?.(), import("./pages/project/$projectId/project-network-graph")]);
const environmentRoute = createRoute({
    getParentRoute: root,
    path: "$projectId/$environmentId",
    component: environmentPage,
    ...loads(canvasReads, canvasCode),
    ...notFoundHere,
});
const environment = () => environmentRoute;
/** An App's panel on the canvas; its code comes with the canvas's. */
const appReads: PageReads<{ appId: string }> = ({ params: { appId } }) => [
    read(api.getApp, { params: { appId } }),
    read(api.getAppSettings, { params: { appId } }),
];
const stackPage = () => import("./pages/project/stack/$stackId/page");
const stackReads: PageReads<{ stackId: string }> = ({ params: { stackId } }) => [
    read(api.getStackPage, { params: { stackId } }),
];

const routeTree = rootRoute.addChildren([
    pageRoute(
        root,
        "/",
        () => import("./pages/page"),
        () => [read(api.getOverview), read(api.listAlerts), read(api.listProjectNames)],
    ),
    pageRoute(root, "accept-invitation", () => import("./pages/accept-invitation/page"), undefined, alone),
    pageRoute(
        root,
        "alerts",
        () => import("./pages/alerts/page"),
        () => [read(api.listAlerts)],
        { fullPanel: true },
    ),
    pageRoute(root, "auth", () => import("./pages/auth/page"), undefined, alone),
    pageRoute(root, "auth/forgot-password", () => import("./pages/auth/forgot-password/page"), undefined, alone),
    pageRoute(root, "auth/reset-password", () => import("./pages/auth/reset-password/page"), undefined, alone),
    pageRoute(
        root,
        "backups",
        () => import("./pages/backups/page"),
        () => [readIfAllowed("accessBackups", read(api.listBackups))],
    ),
    pageRoute(
        root,
        "compute",
        () => import("./pages/compute/page"),
        () => [readIfAllowed("manageCompute", read(api.listComputes))],
    ),
    pageRoute(
        root,
        "compute/add",
        () => import("./pages/compute/add/page"),
        () => [readIfAllowed("manageCompute", read(api.listComputes))],
    ),
    pageRoute(
        root,
        "compute/$computeId",
        () => import("./pages/compute/$computeId/page"),
        ({ params }) => [readIfAllowed("manageCompute", read(api.getCompute, { params }))],
    ),
    pageRoute(
        root,
        "deployments",
        () => import("./pages/deployments/page"),
        ({ search }) => [
            read(api.getDeploymentsSummary),
            ...(search.view === "builds"
                ? [read(api.listBuilds), read(api.listProjectNames)]
                : [readPages(api.listDeployments, { query: { limit: LOAD_MORE_STEP } }), read(api.listProjectNames)]),
        ],
    ),
    pageRoute(
        root,
        "deployments/$deploymentId",
        () => import("./pages/deployments/$deploymentId/page"),
        ({ params }) => [read(api.getDeployment, { params })],
        { fullPanel: true },
    ),
    pageRoute(root, "dev/gallery", () => import("./pages/dev/gallery/page")),
    pageRoute(root, "dev/reference/$screen", () => import("./pages/dev/reference/$screen/page")),
    pageRoute(root, "device", () => import("./pages/device/page"), undefined, alone),
    docsRoute.addChildren([
        pageRoute(docs, "/", () => import("./pages/docs/page")),
        pageRoute(
            docs,
            "$slug",
            () => import("./pages/docs/$slug/page"),
            ({ params }) => [readQuery(docsMarkdownQuery(params.slug))],
        ),
    ]),
    pageRoute(
        root,
        "domains",
        () => import("./pages/domains/page"),
        // Each App domain names its App's Project and Environment; certificate Alerts show on their domain.
        () =>
            [read(api.listDomains), read(api.listProjectNames), read(api.listAlerts)].map((each) =>
                readIfAllowed("manageDomains", each),
            ),
    ),
    pageRoute(root, "error", () => import("./pages/error/page")),
    pageRoute(
        root,
        "monitoring",
        () => import("./pages/monitoring/page"),
        // The board's first range and every Compute, as the page opens: the Servers, the summed series and the lists.
        () => [
            read(api.listMonitoringComputes),
            read(api.getServerUsage),
            read(api.getServerSeries, { query: { range: "1h" } }),
            read(api.getAppUsage),
            read(api.getVolumeUsage),
        ],
    ),
    operatorConsoleRoute.addChildren([
        pageRoute(
            operator,
            "accept-invitation",
            () => import("./pages/operator/accept-invitation/page"),
            undefined,
            alone,
        ),
        pageRoute(operator, "claim", () => import("./pages/operator/claim/page"), undefined, alone),
        operatorConsoleLayout.addChildren([
            pageRoute(
                console_,
                "/",
                () => import("./pages/operator/console/page"),
                () => [readAsOperator(api.getOperatorOverview), readAsOperator(api.listOperatorComputes)],
            ),
            pageRoute(
                console_,
                "audit",
                () => import("./pages/operator/console/audit/page"),
                () => [readAsOperator(api.listOperatorAudit)],
            ),
            pageRoute(
                console_,
                "computes",
                () => import("./pages/operator/console/computes/page"),
                () => [readAsOperator(api.listOperatorComputes)],
            ),
            pageRoute(
                console_,
                "dependencies",
                () => import("./pages/operator/console/dependencies/page"),
                () => [readAsOperator(api.listOperatorDependencies)],
            ),
            pageRoute(
                console_,
                "health",
                () => import("./pages/operator/console/health/page"),
                () => [readAsOperator(api.getOperatorHealth)],
            ),
            pageRoute(
                console_,
                "maintenance",
                () => import("./pages/operator/console/maintenance/page"),
                () => [readAsOperator(api.getOperatorMaintenance)],
            ),
            pageRoute(
                console_,
                "operations",
                () => import("./pages/operator/console/operations/page"),
                ({ search }) => [
                    readAsOperator(api.listOperatorOperations, {
                        query: search.before ? { before: search.before } : {},
                    }),
                ],
            ),
            pageRoute(
                console_,
                "organizations",
                () => import("./pages/operator/console/organizations/page"),
                () => [readAsOperator(api.listOperatorOrganizations)],
            ),
            pageRoute(
                console_,
                "organizations/$organizationId",
                () => import("./pages/operator/console/organizations/$organizationId/page"),
                ({ params }) => [readAsOperator(api.getOperatorOrganization, { params })],
            ),
            pageRoute(
                console_,
                "settings",
                () => import("./pages/operator/console/settings/page"),
                () => [readAsOperator(api.getOperatorSettings)],
            ),
            pageRoute(
                console_,
                "team",
                () => import("./pages/operator/console/team/page"),
                () => [readAsOperator(api.getOperatorTeam)],
            ),
            pageRoute(
                console_,
                "users",
                () => import("./pages/operator/console/users/page"),
                () => [readAsOperator(api.listOperatorUsers)],
            ),
            pageRoute(
                console_,
                "users/$userId",
                () => import("./pages/operator/console/users/$userId/page"),
                ({ params }) => [readAsOperator(api.getOperatorUser, { params })],
            ),
        ]),
    ]),
    pageRoute(
        root,
        "projects",
        () => import("./pages/projects/page"),
        () => [read(api.listProjects), read(api.listProjectNames)],
    ),
    pageRoute(root, "route-auth", () => import("./pages/route-auth/page"), undefined, alone),
    settingsRoute.addChildren([
        pageRoute(settings, "/", () => import("./pages/settings/page")),
        pageRoute(
            settings,
            "account",
            () => import("./pages/settings/account/page"),
            () => [read(api.getAccount), read(api.listApiKeys)],
        ),
        pageRoute(settings, "cli", () => import("./pages/settings/cli/page")),
        pageRoute(settings, "general", () => import("./pages/settings/general/page")),
        pageRoute(
            settings,
            "integrations",
            () => import("./pages/settings/integrations/page"),
            () =>
                [read(api.getIntegrations), read(api.getCloudflare), read(api.getZeeliVault)].map((each) =>
                    readIfAllowed("manageIntegrations", each),
                ),
        ),
        pageRoute(
            settings,
            "notifications",
            () => import("./pages/settings/notifications/page"),
            () => [readIfAllowed("manageOrganization", read(api.getNotifications))],
        ),
        pageRoute(
            settings,
            "team",
            () => import("./pages/settings/team/page"),
            () => [readIfAllowed("manageTeam", read(api.getTeam))],
        ),
    ]),
    pageRoute(root, "unauthorized", () => import("./pages/unauthorized/page")),
    pageRoute(
        root,
        "variable-requests/$requestId",
        () => import("./pages/variable-requests/$requestId/page"),
        undefined,
        alone,
    ),
    createRoute({
        getParentRoute: root,
        path: "$projectId",
        component: environmentPage,
        ...loads(canvasReads, canvasCode),
        ...notFoundHere,
    }),
    environmentRoute.addChildren([
        createRoute({ getParentRoute: environment, path: "$appId", ...loads(appReads) }),
        createRoute({ getParentRoute: environment, path: "$appId/$tab", ...loads(appReads) }),
    ]),
    pageRoute(root, "$projectId/$environmentId/stacks/$stackId", stackPage, stackReads),
    pageRoute(root, "$projectId/$environmentId/stacks/$stackId/$tab", stackPage, stackReads),
]);

export const router = createRouter({
    routeTree,
    parseSearch,
    stringifySearch,
    context: { clients: createDashboardClients() },
    // A hovered or focused link starts its page's code and first reads. TanStack Query decides what is fresh: a page
    // the router still holds opens at once and its loader runs again in the background, which only finds the cache.
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    defaultPendingComponent: Loading,
    defaultErrorComponent: PageError,
    scrollRestoration: true,
    // The frame never scrolls; the page does, inside it (PageViewport).
    scrollToTopSelectors: [`#${PAGE_SCROLL_ID}`],
});

/** Safari has no idle callback; a short timer leaves the first page's own work to finish first. */
const whenIdle = (work: () => void) =>
    typeof requestIdleCallback === "function" ? requestIdleCallback(work) : setTimeout(work, 200);

/**
 * Once the first dashboard page shows, the sidebar's other pages and a Project's canvas load their code, one at a time while
 * the browser is idle. A switch to one then waits only for its first reads, at most `page-data.ts`'s wait, rather than
 * for its code's chunks over a slow connection, while the page left behind stays on screen. The sign-in prompt's form
 * loads beside them, so a page's code that never answers cannot leave a session that ends without it.
 */
function warmFramePages() {
    whenIdle(() => CatchUtils.detach(Promise.resolve(SignInForm.preload?.()), "Loading the sign-in form ahead"));
    const pending = [...framePageCode, canvasCode];
    const next = () => {
        const code = pending.shift();
        if (!code) return;
        whenIdle(() => CatchUtils.detach(Promise.resolve(code()).finally(next), "Loading a page ahead"));
    };
    next();
}

const stopWaiting = router.subscribe("onResolved", ({ toLocation }) => {
    const route = router.getMatchedRoutes(toLocation.pathname)[2];
    if (route?.options.staticData?.standalone || toLocation.pathname.startsWith("/docs")) return;
    stopWaiting();
    warmFramePages();
});
