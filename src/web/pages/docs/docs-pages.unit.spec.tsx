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
import DocsHomePage from "./page";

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
        expect(docsPath("index")).toBe("/docs/index");
        expect(docsPath("cli")).toBe("/docs/cli");
        expect(findDocsPage("missing")).toBeUndefined();
    });

    it("titles each page as its Markdown does, so people and agents read the same title", async () => {
        for (const page of DOCS_PAGES) {
            const markdown = await readFile(path.join(docsFolder, `${page.slug}.md`), "utf8");
            expect(markdown.split("\n")[0], page.slug).toBe(`# ${page.title}`);
        }
    });

    it("renders a page with its group, title, the nav with its sections, and its neighbours", async () => {
        await show(slugPage("quickstart"));
        expect(await screen.findByRole("heading", { level: 1, name: "Quickstart" })).toBeTruthy();
        expect(screen.getAllByText("Get started").length).toBeGreaterThan(0);
        // The nav beside the page and the menu that stands for it on a narrow screen both mark it; the nav lists its sections.
        const current = screen.getAllByRole("link", { name: "Quickstart" });
        expect(current.every((link) => link.getAttribute("aria-current") === "page")).toBe(true);
        await waitFor(() => expect(document.querySelectorAll(".dc-toc-sub").length).toBe(1));
        const sections = [...document.querySelectorAll(".dc-toc-sub")];
        expect(sections[0].querySelectorAll("a").length).toBeGreaterThan(1);
        expect(screen.getByRole("link", { name: "Previous Introduction" }).getAttribute("href")).toBe("/docs/index");
        expect(screen.getByRole("link", { name: "Next AI agents" }).getAttribute("href")).toBe("/docs/agents");
        expect(document.title).toBe("Quickstart · Fastploy docs");
    });

    it("marks the section being read, and names the phone menu for what it holds", async () => {
        await show(slugPage("quickstart"));
        // jsdom lays nothing out, so every section sits at the top: one of them is marked, by class and for readers.
        await waitFor(() =>
            expect(document.querySelectorAll('.dc-toc-sub a[aria-current="location"]')).toHaveLength(1),
        );
        expect(document.querySelector('.dc-toc-sub a[aria-current="location"]')?.className).toBe("on");
        expect(document.querySelector(".dc-menu summary")?.textContent).toBe("Docs pages: Quickstart");
    });

    it("brings the section a link names into view once the page is in", async () => {
        const scrolled = vi.fn();
        Element.prototype.scrollIntoView = scrolled;
        window.history.replaceState(null, "", "#2-log-in");
        await show(slugPage("quickstart"));
        await waitFor(() => expect(scrolled).toHaveBeenCalled());
        expect((scrolled.mock.contexts[0] as Element).id).toBe("2-log-in");
        window.history.replaceState(null, "", window.location.pathname);
    });

    it("says when a page didn't load, and loads it again on Try again", async () => {
        let failing = true;
        vi.stubGlobal("fetch", (url: RequestInfo | URL) =>
            failing ? Promise.resolve(new Response("", { status: 503 })) : serveDocs(url),
        );
        await show(slugPage("quickstart"));
        expect(await screen.findByText("This page didn't load.")).toBeTruthy();
        expect(screen.getByRole("heading", { level: 1, name: "Quickstart" })).toBeTruthy();
        failing = false;
        await act(async () => screen.getByRole("button", { name: "Try again" }).click());
        await waitFor(() => expect(document.querySelector(".dc-copy")).toBeTruthy());
        expect(screen.queryByText("This page didn't load.")).toBeNull();
    });

    it("lists every page under its group at /docs, with where agents start", async () => {
        await show(<DocsHomePage />);
        expect(screen.getByRole("heading", { level: 1, name: "Docs" })).toBeTruthy();
        expect(screen.getByText("/llms.txt")).toBeTruthy();
        for (const group of DOCS_GROUPS) expect(screen.getByRole("region", { name: group })).toBeTruthy();
        for (const page of DOCS_PAGES)
            expect(screen.getByRole("link", { name: `${page.title} ${page.description}` }).getAttribute("href")).toBe(
                docsPath(page.slug),
            );
        expect(document.title).toBe("Fastploy docs");
    });

    it("renders the introduction at /docs/index, and nothing for unknown pages", async () => {
        await show(slugPage("index"));
        expect(await screen.findByRole("heading", { level: 1, name: "Introduction" })).toBeTruthy();
        await waitFor(() => expect(screen.getByText(/runs your applications/)).toBeTruthy());
        expect(screen.queryByRole("link", { name: /^Previous/ })).toBeNull();
        expect(document.title).toBe("Introduction · Fastploy docs");
        cleanup();
        const silenced = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await expect(show(slugPage("missing"))).rejects.toMatchObject({ isNotFound: true });
        silenced.mockRestore();
        cleanup();
        await show(slugPage("api"));
        await waitFor(() => expect(screen.getByRole("link", { name: /^Previous/ })).toBeTruthy());
        expect(screen.queryByRole("link", { name: /^Next/ })).toBeNull();
    });

    it("shows visitors a header with sign in", async () => {
        await showLayout("/docs/quickstart");
        expect((await screen.findByRole("link", { name: "Sign in" })).getAttribute("href")).toBe("/auth");
        expect(document.cookie).toContain("fp-signed-in=0");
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
        expect(document.cookie).toContain("fp-signed-in=1");
    });
});
