import {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

const mocks = vi.hoisted(() => ({ signedIn: undefined as boolean | undefined }));
vi.mock("@/web/components/ui/sonner", () => ({ Toaster: () => null }));
vi.mock("@/web/components/custom/confirm-dialog", () => ({ ConfirmDialog: () => null }));
vi.mock("@/web/components/custom/input-dialog", () => ({ InputDialog: () => null }));
vi.mock("@/web/components/custom/generic-dialog", () => ({ GenericDialog: () => null }));
vi.mock("@/web/components/custom/app-live-status-provider", () => ({ default: () => <i>live-status</i> }));
vi.mock("@/web/components/custom/deployment-activity-panel", () => ({ default: () => <i>deployment-activity</i> }));
vi.mock("@/web/components/custom/time-zone-provider", () => ({
    default: ({ children, prefs }: { children: ReactNode; prefs: { choice: string } }) => (
        <div data-time-zone={prefs.choice}>{children}</div>
    ),
}));
vi.mock("@/web/lib/app-providers", () => ({
    AppProviders: ({ children }: { children: ReactNode }) => children,
    useSignedIn: () => mocks.signedIn,
}));
// `/me` as the guess reads it: the answer itself comes from `useSignedIn` above.
vi.mock("@/web/lib/api/use-api", () => ({ useApiQuery: () => ({ error: undefined }) }));
vi.mock("./shell/sidebar", () => ({ Sidebar: () => <i>sidebar</i> }));
vi.mock("./shell/app-frame", () => ({
    AppFrame: ({
        children,
        prefs,
        sidebar,
    }: {
        children: ReactNode;
        prefs: { collapsed: boolean };
        sidebar: ReactNode;
    }) => (
        <div data-testid="frame" data-sidebar-collapsed={String(prefs.collapsed)}>
            {sidebar}
            {children}
        </div>
    ),
}));
vi.mock("./shell/breadcrumbs-generator", () => ({ BreadcrumbsGenerator: () => <i>breadcrumbs</i> }));

import RootLayout from "./root";

async function renderRoot(url = "/", staticData: { standalone?: boolean } = {}) {
    const rootRoute = createRootRoute({ component: RootLayout });
    const page = createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        staticData,
        component: () => <p>page</p>,
    });
    const docs = createRoute({ getParentRoute: () => rootRoute, path: "/docs", component: () => <p>docs</p> });
    const other = createRoute({ getParentRoute: () => rootRoute, path: "/auth/other", component: () => <p>other</p> });
    const router = createRouter({
        routeTree: rootRoute.addChildren([page, docs, other]),
        history: createMemoryHistory({ initialEntries: [url] }),
    });
    render(<RouterProvider router={router} />);
    await router.load();
}

beforeEach(() => {
    // biome-ignore lint/suspicious/noDocumentCookie: expiring the test's own cookies between cases.
    for (const name of ["fp-sidebar-collapsed", "fp-time-zone", "fp-signed-in"])
        document.cookie = `${name}=; max-age=0; path=/`;
});
afterEach(cleanup);

describe("RootLayout", () => {
    it("frames the page with the sidebar, the breadcrumbs and the live watchers for someone signed in", async () => {
        mocks.signedIn = true;
        await renderRoot();
        expect(await screen.findByText("page")).toBeTruthy();
        expect(screen.getByText("sidebar")).toBeTruthy();
        expect(screen.getByText("breadcrumbs")).toBeTruthy();
        expect(screen.getByText("live-status")).toBeTruthy();
        expect(screen.getByText("deployment-activity")).toBeTruthy();
        expect(screen.getByTestId("frame").dataset.sidebarCollapsed).toBe("false");
    });

    it("keeps a folded sidebar and the picked time zone from this browser's cookies", async () => {
        mocks.signedIn = true;
        // biome-ignore lint/suspicious/noDocumentCookie: the preferences under test.
        document.cookie = "fp-sidebar-collapsed=1; path=/";
        // biome-ignore lint/suspicious/noDocumentCookie: the preferences under test.
        document.cookie = "fp-time-zone=utc; path=/";
        await renderRoot();
        await screen.findByText("page");
        expect(screen.getByTestId("frame").dataset.sidebarCollapsed).toBe("true");
        expect(document.querySelector("[data-time-zone]")?.getAttribute("data-time-zone")).toBe("utc");
    });

    it("shows a visitor the page alone, without the frame or the live watchers", async () => {
        mocks.signedIn = false;
        await renderRoot();
        expect(await screen.findByText("page")).toBeTruthy();
        expect(screen.queryByTestId("frame")).toBeNull();
        expect(screen.queryByText("live-status")).toBeNull();
    });

    it.each([true, undefined])(
        "shows a standalone page alone and at once, signed in or still asking (%s)",
        async (signedIn) => {
            mocks.signedIn = signedIn;
            await renderRoot("/", { standalone: true });
            expect(await screen.findByText("page")).toBeTruthy();
            expect(screen.queryByTestId("frame")).toBeNull();
            expect(screen.queryByText("sidebar")).toBeNull();
            expect(screen.queryByText("live-status")).toBeNull();
        },
    );

    it("paints the docs at once while /me answers, in the frame this browser was last in", async () => {
        mocks.signedIn = undefined;
        await renderRoot("/docs");
        // Never signed in here: the docs alone, as a visitor reads them.
        expect(await screen.findByText("docs")).toBeTruthy();
        expect(screen.queryByTestId("frame")).toBeNull();
        cleanup();
        // biome-ignore lint/suspicious/noDocumentCookie: the hint under test.
        document.cookie = "fp-signed-in=1; path=/";
        await renderRoot("/docs");
        // Signed in last time: the product's frame, its sidebar still to come, around the page.
        expect(await screen.findByText("docs")).toBeTruthy();
        expect(screen.getByTestId("frame")).toBeTruthy();
        expect(screen.queryByText("sidebar")).toBeNull();
    });

    it("holds a dashboard page's frame while /me answers, and reads any other public page as a visitor's", async () => {
        mocks.signedIn = undefined;
        await renderRoot("/");
        expect(screen.getByTestId("frame")).toBeTruthy();
        expect(screen.queryByText("page")).toBeNull();
        cleanup();
        await renderRoot("/auth/other");
        expect(await screen.findByText("other")).toBeTruthy();
        expect(screen.queryByTestId("frame")).toBeNull();
    });

    it("remembers whether this browser is signed in once /me answers", async () => {
        mocks.signedIn = true;
        await renderRoot();
        await screen.findByText("page");
        expect(document.cookie).toContain("fp-signed-in=1");
    });
});
