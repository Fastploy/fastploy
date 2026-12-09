import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { type ReactNode, Suspense } from "react";

vi.mock("@/web/components/breadcrumbs-setter", () => ({ default: () => null }));

import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import DocsPage from "./$slug/page";
import { DOCS_GROUPS, DOCS_PAGES, docsPath, findDocsPage } from "./docs-pages";
import DocsLayout from "./layout";
import DocsIndexPage from "./page";

const docsFolder = path.join(process.cwd(), "public", "docs");

/** Serves `public/docs` as the dashboard's own origin does. */
async function serveDocs(url: RequestInfo | URL) {
    const file = /^\/docs\/([\w-]+)\.md$/.exec(String(url))?.[1];
    if (!file || !existsSync(path.join(docsFolder, `${file}.md`))) return new Response("", { status: 404 });
    return new Response(await readFile(path.join(docsFolder, `${file}.md`), "utf8"));
}

let api: ReturnType<typeof createTestApi>;
let routing: ReturnType<typeof createTestRouter>;

async function show(node: ReactNode) {
    await act(async () => {
        render(
            <api.wrapper>
                <Suspense>{node}</Suspense>
            </api.wrapper>,
            { wrapper: routing.wrapper },
        );
    });
}

/** The layout as the root route, at `url`. */
async function showLayout(url: string) {
    const router = createRouter({
        routeTree: createRootRoute({ component: DocsLayout }),
        history: createMemoryHistory({ initialEntries: [url] }),
    });
    await act(async () => {
        render(
            <api.wrapper>
                <RouterProvider router={router} />
            </api.wrapper>,
        );
    });
}

const slugPage = (slug: string) => <DocsPage slug={slug} />;

describe("docs pages", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        routing = createTestRouter("/docs/quickstart");
        api.answer(appContracts.getMe, new ApiProblem(401, {}));
        vi.stubGlobal("fetch", serveDocs);
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("has a Markdown file for every page, and paths people and agents can reach", () => {
        for (const page of DOCS_PAGES)
            expect(existsSync(path.join(docsFolder, `${page.slug}.md`)), page.slug).toBe(true);
        expect(DOCS_GROUPS).toEqual(["Get started", "Guides", "Reference"]);
        expect(docsPath("index")).toBe("/docs");
        expect(docsPath("cli")).toBe("/docs/cli");
        expect(findDocsPage("missing")).toBeUndefined();
    });

    it("renders a page with its title, the Markdown link, on this page, and its neighbours", async () => {
        await show(slugPage("quickstart"));
        expect(await screen.findByRole("heading", { level: 1, name: "Quickstart" })).toBeTruthy();
        expect(screen.getByRole("link", { name: "This page as Markdown, for agents" }).getAttribute("href")).toBe(
            "/docs/quickstart.md",
        );
        expect(screen.getByText("On this page")).toBeTruthy();
        expect(screen.getByRole("link", { name: "Previous: Introduction" }).getAttribute("href")).toBe("/docs");
        expect(screen.getByRole("link", { name: "Next: AI agents" }).getAttribute("href")).toBe("/docs/agents");
        expect(document.title).toBe("Quickstart · Fastploy docs");
    });

    it("renders the introduction at /docs, and nothing for unknown pages or the index slug", async () => {
        await show(<DocsIndexPage />);
        expect(await screen.findByRole("heading", { level: 1, name: "Fastploy" })).toBeTruthy();
        expect(screen.queryByRole("link", { name: /^Previous/ })).toBeNull();
        expect(document.title).toBe("Fastploy docs");
        cleanup();
        const silenced = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await expect(show(slugPage("missing"))).rejects.toMatchObject({ isNotFound: true });
        await expect(show(slugPage("index"))).rejects.toMatchObject({ isNotFound: true });
        silenced.mockRestore();
        cleanup();
        await show(slugPage("api"));
        await waitFor(() => expect(screen.getByRole("link", { name: /^Previous/ })).toBeTruthy());
        expect(screen.queryByRole("link", { name: /^Next/ })).toBeNull();
    });

    it("shows visitors a header with sign in, and the index with the current page marked", async () => {
        await showLayout("/docs/quickstart");
        expect((await screen.findByRole("link", { name: "Sign in" })).getAttribute("href")).toBe("/auth");
        const current = screen.getAllByRole("link", { name: "Quickstart" });
        expect(current.every((link) => link.getAttribute("aria-current") === "page")).toBe(true);
    });

    it("leaves the header out for someone signed in, who reads the docs inside the product", async () => {
        api.answer(appContracts.getMe, {
            user: { id: "u", email: "ada@example.com", name: "Ada", twoFactorEnabled: false },
            organization: { id: "org-1", name: "Acme", role: "member" },
            organizations: [{ id: "org-1", name: "Acme" }],
            platformRole: null,
            can: {
                manageOrganization: false,
                manageTeam: false,
                manageIntegrations: false,
                manageCompute: false,
                manageDomains: false,
                accessBackups: false,
                operator: null,
            },
            projects: {},
            apps: {},
        });
        await showLayout("/elsewhere");
        await waitFor(() => expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull());
        expect(screen.getByText("Documentation")).toBeTruthy();
    });
});
