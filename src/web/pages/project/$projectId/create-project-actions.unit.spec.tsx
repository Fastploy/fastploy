import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { GitHubInstallationViewModel } from "@/shared/model/github-app.model";
import { templateOptions } from "@/shared/templates/all.templates";
import CreateProjectActions, { type MenuStart, type MenuTarget } from "./create-project-actions";
import { NewMenuProvider } from "./new-menu";
import { templateDetail } from "./template-detail.utils";

const mocks = vi.hoisted(() => ({
    invalidate: vi.fn(),
    quick: vi.fn(),
    template: vi.fn(),
    setup: vi.fn(),
    repositories: vi.fn(),
    linkFile: vi.fn(),
    installUrl: vi.fn(),
    branches: vi.fn(),
    createProject: vi.fn(),
    discardProject: vi.fn(),
}));
let routing = createTestRouter();
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: mocks.invalidate }) }));

type FakeResult = { status: string; data?: unknown; message?: string };
/** The fakes below answer `{ status, data }` or `{ status, message }`; a failure becomes the problem the API would throw. */
async function answer(result: Promise<FakeResult>, shape: (data: unknown) => unknown = (data) => data) {
    const { status, data, message } = await result;
    if (status !== "success") throw new Error(message ?? "refused");
    return shape(data);
}
type Input = {
    params: { projectId: string };
    body: Record<string, unknown>;
    query: { installationId: string; projectId?: string };
};
vi.mock("@/web/lib/permissions/use-permissions", () => ({
    usePermissions: () => ({ permissions: { can: { manageOrganization: true } } }),
}));
vi.mock("@/web/lib/api/use-api", () => ({
    /** Only the branch page reads through a query: a repository's branches. */
    useApiQuery: (_contract: unknown, { query }: { query: { githubRepositoryId: string } }) =>
        mocks.branches(query.githubRepositoryId),
    useApiMutation: ({ path }: { path: string }) => ({
        isPending: false,
        mutateAsync: ({ params, body }: Input) => {
            if (path === "/projects") return answer(mocks.createProject(body));
            if (path === "/projects/discard") return answer(mocks.discardProject(body));
            if (path.endsWith("/quick-source"))
                return answer(mocks.quick(params.projectId, body.environmentId, body.source), (appId) => ({
                    appId,
                    message: "added",
                }));
            if (path.endsWith("/from-template")) {
                mocks.setup(body.templateName, { version: body.version, size: body.size });
                return answer(
                    mocks.template(params.projectId, body.environmentId, body.templateName, body.deploy),
                    (appIds) => ({
                        appIds,
                        message: "added",
                    }),
                );
            }
            return answer(mocks.linkFile(params.projectId, body));
        },
    }),
}));
/** The reads the page makes through the client: a Project's repositories, the GitHub App install, an image. */
const reads: Record<string, (input: Input) => Promise<unknown>> = {
    "/git-connections/github-install-url": () => answer(mocks.installUrl(), (url) => ({ url })),
    "/registry-connections/choices": async () => [],
    "/image-inspection": async () => ({ connection: null, ports: [80], problem: null, message: null }),
};
vi.mock("@/web/lib/api/api-provider", () => ({
    useApiContext: () => ({
        client: {
            call: ({ path }: { path: string }, input: Input) =>
                (
                    reads[path] ??
                    (() => answer(mocks.repositories(input.query.projectId, "env", input.query.installationId)))
                )(input),
        },
    }),
}));

const installation = (id: string, accountLogin: string, accountType = "Organization"): GitHubInstallationViewModel => ({
    id,
    installationId: `9${id.length}`,
    accountLogin,
    accountType,
    repositorySelection: "selected",
    suspendedAt: null,
    removedAt: null,
});

const repository = (name: string, owner = "acme", defaultBranch = "main") => ({
    id: `r-${name}`,
    name,
    fullName: `${owner}/${name}`,
    private: true,
    defaultBranch,
    owner,
});

beforeEach(() => {
    routing = createTestRouter();
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    Element.prototype.scrollIntoView = vi.fn();
    mocks.quick.mockResolvedValue({ status: "success", data: "new-app" });
    mocks.template.mockResolvedValue({ status: "success", data: ["template-app", "second-app"] });
    mocks.repositories.mockResolvedValue({ status: "success", data: [] });
    mocks.branches.mockReturnValue({ data: ["main", "feature/search"], isLoading: false, error: null });
    mocks.createProject.mockResolvedValue({
        status: "success",
        data: { id: "new-project", name: "shop", environmentId: "new-env" },
    });
    mocks.discardProject.mockResolvedValue({ status: "success" });
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

const IN_PRODUCTION: MenuTarget = { projectId: "project", environmentId: "env", environmentName: "Production" };

function openMenu(
    githubInstallations?: GitHubInstallationViewModel[],
    canConnectGitHub = true,
    target: MenuTarget = IN_PRODUCTION,
) {
    const label = "computes" in target ? "New Project" : "New";
    render(
        <CreateProjectActions
            target={target}
            githubInstallations={githubInstallations}
            templates={templateOptions}
            canConnectGitHub={canConnectGitHub}
            trigger={{ label }}
        />,
        { wrapper: routing.wrapper },
    );
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(
        screen.getByRole("dialog", { name: "computes" in target ? "New Project" : "Add to Production" }),
    ).toBeTruthy();
}

const input = () => screen.getByRole("combobox");
const row = (name: string | RegExp) => screen.getByRole("option", { name });
const rowNames = () => screen.queryAllByRole("option").map((option) => option.textContent);
const search = (text: string) => fireEvent.change(input(), { target: { value: text } });
const key = (name: string) => fireEvent.keyDown(input(), { key: name });

/**
 * The image page inspects a typed image once typing pauses for 400 ms. Tests that wait for the inspection run on
 * fake timers and move past the pause instead of waiting for it.
 */
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
async function settle() {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
    });
}

describe("CreateProjectActions", () => {
    it("lists the ways to add an App on its first page, and every database one step in", async () => {
        openMenu();
        expect(rowNames()).toEqual([
            "GitHub Repository",
            "DatabasePostgreSQL, MongoDB, MariaDB…",
            "Container Image",
            "fastploy.yamlApps defined in your repo",
            "Import ComposeEach service becomes an App",
            "Empty AppChoose its source later",
        ]);

        await act(async () => fireEvent.click(row(/^Database/)));
        expect(screen.getByRole("button", { name: "Database" })).toBeTruthy();
        expect(rowNames()).toEqual(templateOptions.map((template) => `${template.name}${templateDetail(template)}`));
        // The page title names them: they need no heading.
        expect(screen.queryByText("Databases")).toBeNull();
    });

    it("cuts a database's description short before its name, so PostgreSQL shows whole", async () => {
        openMenu();
        await act(async () => fireEvent.click(row(/^Database/)));
        const name = screen.getByText("PostgreSQL", { selector: "span" });
        const detail = name.nextElementSibling;
        expect(detail?.textContent).toMatch(/^Version /);
        // The description starts from no width and takes only what the name leaves; the name keeps its own.
        expect(detail?.className).toContain("flex-1");
        expect(name.className).not.toContain("flex-1");
    });

    it("adds a database with one pick, at its recommended version and usual size, and opens its Deployments", async () => {
        openMenu();
        await act(async () => fireEvent.click(row(/^Database/)));
        await act(async () => fireEvent.click(row(/^MySQL/)));
        await waitFor(() => expect(mocks.template).toHaveBeenCalledWith("project", "env", "MySQL", true));
        // Without a version or size the API adds the recommended version at the template's size.
        expect(mocks.setup).toHaveBeenCalledWith("MySQL", { version: undefined, size: undefined });
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ href: "/project/env/template-app/deployments", resetScroll: false }),
        );
    });

    it("adds a database found by its name with Enter", async () => {
        openMenu();
        search("clickh");
        expect(rowNames()).toEqual(["ClickHouseVersion 26.8 · Column-oriented database for analytics"]);
        await act(async () => key("Enter"));
        await waitFor(() => expect(mocks.template).toHaveBeenCalledWith("project", "env", "ClickHouse", true));
    });

    it("finds a database by what it is for, and every database by the word", () => {
        openMenu();
        search("analytics");
        expect(rowNames()[0]).toContain("ClickHouse");
        expect(screen.getByText("Databases")).toBeTruthy();
        search("database");
        for (const { name } of templateOptions) expect(rowNames().join("\n")).toContain(name);
    });

    it("moves through every row with the arrow keys and chooses with Enter", async () => {
        openMenu();
        expect(row(/GitHub Repository/).getAttribute("aria-selected")).toBe("true");
        key("ArrowDown");
        expect(row(/^Database/).getAttribute("aria-selected")).toBe("true");
        key("End");
        const last = screen.getAllByRole("option").at(-1);
        expect(last?.getAttribute("aria-selected")).toBe("true");
        key("Home");
        key("ArrowDown");
        await act(async () => key("Enter"));
        expect(screen.getByRole("button", { name: "Database" })).toBeTruthy();
    });

    it("offers to add an image typed in the first page's search, and opens the image page with it", async () => {
        fakeTimers();
        openMenu();
        search("postgres");
        expect(rowNames().some((name) => name?.startsWith("Add image"))).toBe(false);
        search("ghcr.io/acme/web:1");
        expect(rowNames()[0]).toBe("Add image ghcr.io/acme/web:1");
        search("nginx:alpine");
        expect(rowNames()[0]).toBe("Add image nginx:alpine");

        await act(async () => key("Enter"));

        expect(screen.getByRole("button", { name: "Container Image" })).toBeTruthy();
        expect((input() as HTMLInputElement).value).toBe("nginx:alpine");
        await settle();
        expect(screen.getByText("Pulled without credentials. It exposes port 80.")).toBeTruthy();
        expect(row(/nginx:alpine/)).toBeTruthy();
        expect(mocks.quick).not.toHaveBeenCalled();
    });

    it.each(["https://github.com/acme/web", "https://gitlab.com/acme/web.git", "git@github.com:acme/web.git"])(
        "says how to add the repository at %s",
        async (url) => {
            openMenu();
            search(url);
            expect(screen.queryByText(/Nothing matches/)).toBeNull();
            expect(rowNames()).toEqual([expect.stringContaining("Add an empty App")]);
            expect(screen.getByText("then connect this repository as its source")).toBeTruthy();
            await act(async () => key("Enter"));
            expect(mocks.quick).toHaveBeenCalledWith("project", "env", { kind: "empty", deploy: false });
        },
    );

    it("says so when nothing matches", () => {
        openMenu();
        search("zzzz");
        expect(screen.getByText("Nothing matches “zzzz”.")).toBeTruthy();
        expect(rowNames()).toEqual([]);
    });

    it("adds an empty App and opens it on the canvas", async () => {
        openMenu();
        await act(async () => fireEvent.click(row(/Empty App/)));
        expect(mocks.quick).toHaveBeenCalledWith("project", "env", { kind: "empty", deploy: false });
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ href: "/project/env/new-app", resetScroll: false }),
        );
    });

    it("starts a Compose import in the URL", async () => {
        const pushState = vi.spyOn(window.history, "pushState");
        openMenu();
        await act(async () => fireEvent.click(row(/Import Compose/)));
        expect(pushState).toHaveBeenCalledWith(null, "", "/project/env?import=compose");
    });

    it("keeps typing in the search after a row opens its page", () => {
        openMenu();
        fireEvent.click(row(/Container Image/));
        expect(document.activeElement).toBe(input());
    });

    it("adds an image that exposes no port without one, and says it gets no domain", async () => {
        const inspection = reads["/image-inspection"];
        reads["/image-inspection"] = async () => ({ connection: null, ports: [], problem: null, message: null });
        try {
            fakeTimers();
            openMenu();
            fireEvent.click(row(/Container Image/));
            fireEvent.change(input(), { target: { value: "alpine:3.22" } });
            await settle();
            expect(screen.getByText("no port, so no domain")).toBeTruthy();
            expect(screen.getByPlaceholderText("None")).toBeTruthy();
            await act(async () => fireEvent.keyDown(input(), { key: "Enter" }));
            expect(mocks.quick).toHaveBeenCalledWith("project", "env", {
                kind: "image",
                containerImageSource: "alpine:3.22",
                containerRegistryConnectionId: null,
                port: undefined,
                deploy: true,
            });
        } finally {
            reads["/image-inspection"] = inspection;
        }
    });

    it("adds a typed container image on the port it exposes, and goes back with Backspace or Escape", async () => {
        fakeTimers();
        openMenu();
        fireEvent.click(row(/Container Image/));
        fireEvent.change(input(), { target: { value: "nginx:alpine" } });
        await settle();
        expect(screen.getByText("Pulled without credentials. It exposes port 80.")).toBeTruthy();
        await act(async () => fireEvent.keyDown(input(), { key: "Enter" }));
        expect(mocks.quick).toHaveBeenCalledWith("project", "env", {
            kind: "image",
            containerImageSource: "nginx:alpine",
            containerRegistryConnectionId: null,
            port: 80,
            deploy: true,
        });
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({
                href: "/project/env/new-app/deployments",
                resetScroll: false,
            }),
        );
        // The rest needs no inspection: it waits for the menu to open again, on real time.
        vi.useRealTimers();

        fireEvent.click(screen.getByRole("button", { name: "New" }));
        await waitFor(() => fireEvent.click(row(/Container Image/)));
        fireEvent.change(input(), { target: { value: "redis:7" } });
        await act(async () => fireEvent.click(row(/redis:7/)));
        expect(mocks.quick).toHaveBeenLastCalledWith(
            "project",
            "env",
            expect.objectContaining({
                kind: "image",
                containerImageSource: "redis:7",
            }),
        );

        fireEvent.click(screen.getByRole("button", { name: "New" }));
        await waitFor(() => fireEvent.click(row(/Container Image/)));
        fireEvent.keyDown(input(), { key: "Escape" });
        expect(row(/Empty App/)).toBeTruthy();
        fireEvent.click(row(/Container Image/));
        key("Backspace");
        expect(row(/Empty App/)).toBeTruthy();
    });

    it("connects GitHub in a new tab for an admin, and asks others to find one", async () => {
        const tab = { location: { href: "" }, close: vi.fn() };
        const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
        mocks.installUrl.mockResolvedValue({
            status: "success",
            data: "https://github.com/apps/fastploy/installations/new?state=s",
        });
        openMenu([{ ...installation("gone", "old"), removedAt: new Date(0) }]);
        fireEvent.click(row(/GitHub Repository/));
        await act(async () => fireEvent.click(row("Connect GitHub")));
        expect(open).toHaveBeenCalledWith("", "_blank");
        expect(tab.location.href).toBe("https://github.com/apps/fastploy/installations/new?state=s");

        mocks.installUrl.mockResolvedValue({ status: "error", message: "GitHub App is not configured." });
        await act(async () => fireEvent.click(row("Connect GitHub")));
        expect(tab.close).toHaveBeenCalled();

        cleanup();
        openMenu([], false);
        fireEvent.click(row(/GitHub Repository/));
        expect(screen.getByText("GitHub isn't connected yet. Ask an admin to connect it.")).toBeTruthy();
        expect(screen.queryByRole("option")).toBeNull();
    });

    it("lists repositories per installation, adds the picked one, and links to each account's access", async () => {
        const open = vi.spyOn(window, "open").mockReturnValue(null);
        mocks.repositories.mockImplementation(async (_project, _env, installationId: string) =>
            installationId === "one"
                ? { status: "success", data: [repository("web")] }
                : { status: "error", message: "No access" },
        );
        openMenu([installation("one", "acme"), installation("two", "jane", "User")]);
        fireEvent.click(row(/GitHub Repository/));
        expect(screen.getByRole("status", { name: "Loading repositories" })).toBeTruthy();
        await waitFor(() => expect(row(/^web/)).toBeTruthy());
        expect(screen.getByText("acme", { selector: "[cmdk-group-heading]" })).toBeTruthy();

        fireEvent.click(row("Add repositories on acme"));
        expect(open).toHaveBeenCalledWith(
            "https://github.com/organizations/acme/settings/installations/93",
            "_blank",
            "noopener",
        );
        fireEvent.click(row("Add repositories on jane"));
        expect(open).toHaveBeenLastCalledWith("https://github.com/settings/installations/93", "_blank", "noopener");
        expect(row("Connect another GitHub account")).toBeTruthy();

        fireEvent.click(row(/^web/));
        await act(async () => fireEvent.click(row(/^main/)));
        expect(mocks.quick).toHaveBeenCalledWith("project", "env", {
            kind: "github",
            githubAppInstallationId: "one",
            githubRepositoryId: "r-web",
            gitBranch: "main",
            rootDirectory: "",
            deploy: true,
        });
    });

    it("finds a repository from the first page while searching", async () => {
        mocks.repositories.mockResolvedValue({ status: "success", data: [repository("storefront")] });
        openMenu([installation("one", "acme")]);
        await waitFor(() => expect(mocks.repositories).toHaveBeenCalledTimes(1));
        expect(screen.queryByText("Repositories")).toBeNull();
        search("storef");
        await waitFor(() => expect(row(/storefront/)).toBeTruthy());
        fireEvent.click(row(/storefront/));
        expect(mocks.branches).toHaveBeenCalledWith("r-storefront");
        // Back goes to the first page's search it was found in, not to the repositories page.
        fireEvent.keyDown(input(), { key: "Escape" });
        expect((input() as HTMLInputElement).value).toBe("storef");
        expect(screen.queryByText("Search repositories…")).toBeNull();
        fireEvent.click(row(/storefront/));
        await act(async () => key("Enter"));
        expect(mocks.quick).toHaveBeenCalledWith("project", "env", {
            kind: "github",
            githubAppInstallationId: "one",
            githubRepositoryId: "r-storefront",
            gitBranch: "main",
            rootDirectory: "",
            deploy: true,
        });
    });

    it("shows a picked repository's branches, its default one first and chosen, with its root directory", async () => {
        mocks.repositories.mockResolvedValue({ status: "success", data: [repository("web")] });
        openMenu([installation("one", "acme")]);
        fireEvent.click(row(/GitHub Repository/));
        await waitFor(() => expect(row(/^web/)).toBeTruthy());
        expect(screen.getByText("to choose")).toBeTruthy();
        fireEvent.click(row(/^web/));

        expect(screen.getByText("Branch of acme/web", { selector: "[cmdk-group-heading]" })).toBeTruthy();
        expect(rowNames()).toEqual(["maindefault branch", "feature/search"]);
        expect(row(/^main/).getAttribute("aria-selected")).toBe("true");
        expect(screen.getByText("to deploy now")).toBeTruthy();

        const root = screen.getByLabelText("Root directory");
        fireEvent.change(root, { target: { value: "../shared" } });
        expect(screen.getByText("Root directory must be a folder inside the repository.")).toBeTruthy();
        await act(async () => fireEvent.click(row(/^feature\/search/)));
        expect(mocks.quick).not.toHaveBeenCalled();

        fireEvent.change(root, { target: { value: "apps/web" } });
        // Enter in the root directory, and Home or End, stay in it.
        await act(async () => fireEvent.keyDown(root, { key: "Enter" }));
        fireEvent.keyDown(root, { key: "End" });
        expect(mocks.quick).not.toHaveBeenCalled();
        expect(row(/^main/).getAttribute("aria-selected")).toBe("true");

        search("search");
        expect(rowNames()).toEqual(["feature/search"]);
        search("release");
        expect(screen.getByText("No branch matches.")).toBeTruthy();
        search("feature");
        await act(async () => key("Enter"));
        expect(mocks.quick).toHaveBeenCalledWith("project", "env", {
            kind: "github",
            githubAppInstallationId: "one",
            githubRepositoryId: "r-web",
            gitBranch: "feature/search",
            rootDirectory: "apps/web",
            deploy: true,
        });
    });

    it("says nothing matches only once a repository's branches are listed", async () => {
        mocks.branches.mockReturnValue({ data: undefined, isLoading: true, error: null });
        mocks.repositories.mockResolvedValue({ status: "success", data: [repository("web")] });
        openMenu([installation("one", "acme")]);
        fireEvent.click(row(/GitHub Repository/));
        await waitFor(() => expect(row(/^web/)).toBeTruthy());
        fireEvent.click(row(/^web/));
        search("feat");

        expect(screen.getByRole("status").textContent).toContain("Loading branches");
        expect(screen.queryByText(/Nothing matches/)).toBeNull();
        expect(screen.queryByText("No branch matches.")).toBeNull();
    });

    it("deploys the default branch when its repository's branches can't be listed, and goes back to repositories", async () => {
        mocks.branches.mockReturnValue({ data: undefined, isLoading: false, error: new Error("GitHub is down") });
        mocks.repositories.mockResolvedValue({ status: "success", data: [repository("web", "acme", "trunk")] });
        openMenu([installation("one", "acme")]);
        fireEvent.click(row(/GitHub Repository/));
        await waitFor(() => expect(row(/^web/)).toBeTruthy());
        fireEvent.click(row(/^web/));

        expect(screen.getByText("Couldn't list the branches of web. Its default branch deploys.")).toBeTruthy();
        expect(rowNames()).toEqual(["trunkdefault branch"]);
        fireEvent.keyDown(input(), { key: "Escape" });
        expect(row(/^web/)).toBeTruthy();
    });

    it("deploys a picked repository now, or adds it with its Variables open first", async () => {
        mocks.repositories.mockResolvedValue({ status: "success", data: [repository("web"), repository("api")] });
        openMenu([installation("one", "acme")]);
        fireEvent.click(row(/GitHub Repository/));
        await waitFor(() => expect(row(/^web/)).toBeTruthy());
        // The owner is the group's heading; the row names the repository and its default branch.
        expect(row(/^web/).textContent).toBe("webmain");
        expect(screen.getByText("acme", { selector: "[cmdk-group-heading]" })).toBeTruthy();
        fireEvent.click(row(/^web/));
        expect(screen.getByText("to add variables first")).toBeTruthy();
        expect(within(row(/^main/)).getByRole("button", { name: "Add variables first" })).toBeTruthy();

        await act(async () => fireEvent.keyDown(input(), { key: "Enter", metaKey: true }));
        expect(mocks.quick).toHaveBeenCalledWith("project", "env", {
            kind: "github",
            githubAppInstallationId: "one",
            githubRepositoryId: "r-web",
            gitBranch: "main",
            rootDirectory: "",
            deploy: false,
        });
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({
                href: "/project/env/new-app/variables",
                resetScroll: false,
            }),
        );

        fireEvent.click(screen.getByRole("button", { name: "New" }));
        fireEvent.click(row(/GitHub Repository/));
        await waitFor(() => expect(row(/^api/)).toBeTruthy());
        fireEvent.click(row(/^api/));
        const addFirst = row(/^feature\/search/).querySelector<HTMLButtonElement>("[data-alternate]");
        await act(async () => addFirst?.click());
        expect(mocks.quick).toHaveBeenCalledTimes(2);
        expect(mocks.quick).toHaveBeenLastCalledWith(
            "project",
            "env",
            expect.objectContaining({ gitBranch: "feature/search", deploy: false }),
        );

        // Ctrl+Enter on a row without the choice acts like Enter.
        fireEvent.click(screen.getByRole("button", { name: "New" }));
        await act(async () => fireEvent.keyDown(input(), { key: "Enter", ctrlKey: true }));
        expect(screen.getByRole("button", { name: "GitHub Repository" })).toBeTruthy();
        expect(mocks.quick).toHaveBeenCalledTimes(2);
    });

    it("shows how often a template deploys once it has enough deploys", () => {
        render(
            <CreateProjectActions
                target={IN_PRODUCTION}
                templates={[
                    { ...templateOptions[0], name: "PostgreSQL", stats: { deploys: 1234, successRate: 0.984 } },
                    { ...templateOptions[0], name: "Redis" },
                ]}
            />,
            { wrapper: routing.wrapper },
        );
        fireEvent.click(screen.getByRole("button", { name: "New" }));
        fireEvent.click(row(/^Database/));
        expect(row(/^PostgreSQL/).textContent).toContain("1.23K deploys · 98% succeed");
        expect(row(/^Redis/).textContent).not.toContain("deploys");
    });

    it("explains an installation without repositories, and never leaves a search at a dead end", async () => {
        openMenu([installation("one", "acme")]);
        fireEvent.click(row(/GitHub Repository/));
        expect(await screen.findByText("No repositories shared with Fastploy yet.")).toBeTruthy();
        expect(row("Add repositories on acme")).toBeTruthy();

        search("clickhouse");
        fireEvent.click(row("Search everything for “clickhouse”"));
        expect((input() as HTMLInputElement).value).toBe("clickhouse");
        expect(row(/ClickHouse/)).toBeTruthy();
    });

    it("loads repositories again when the person comes back from GitHub", async () => {
        openMenu([installation("one", "acme")]);
        await waitFor(() => expect(mocks.repositories).toHaveBeenCalledTimes(1));
        await act(async () => window.dispatchEvent(new Event("focus")));
        expect(mocks.invalidate).toHaveBeenCalled();
        await waitFor(() => expect(mocks.repositories).toHaveBeenCalledTimes(2));
    });

    it("opens itself at the canvas's link, on its fastploy.yaml page, and drops the link once dismissed", () => {
        const forget = vi.fn();
        render(
            <NewMenuProvider value={{ open: vi.fn(), register: vi.fn(), link: { page: "file", forget } }}>
                <CreateProjectActions target={IN_PRODUCTION} templates={templateOptions} />
            </NewMenuProvider>,
            { wrapper: routing.wrapper },
        );
        const menu = screen.getByRole("dialog", { name: "Add to Production" });
        expect(screen.getByRole("button", { name: "fastploy.yaml" })).toBeTruthy();
        fireEvent.keyDown(menu, { key: "Escape" });
        expect(forget).not.toHaveBeenCalled();
        fireEvent.keyDown(screen.getByRole("dialog", { name: "Add to Production" }), { key: "Escape" });
        expect(forget).toHaveBeenCalledOnce();
    });

    it("drops the canvas's link once what it opened for is added, so the menu does not open again", async () => {
        mocks.repositories.mockResolvedValue({ status: "success", data: [repository("shop", "acme", "trunk")] });
        mocks.linkFile.mockResolvedValueOnce({ status: "success", data: { stackId: "stack-1" } });
        const forget = vi.fn();
        render(
            <NewMenuProvider value={{ open: vi.fn(), register: vi.fn(), link: { page: "file", forget } }}>
                <CreateProjectActions
                    target={IN_PRODUCTION}
                    templates={templateOptions}
                    githubInstallations={[installation("one", "acme")]}
                />
            </NewMenuProvider>,
            { wrapper: routing.wrapper },
        );
        await waitFor(() => expect(row(/^shop/)).toBeTruthy());
        await act(async () => fireEvent.click(row(/^shop/)));
        expect(mocks.linkFile).toHaveBeenCalledOnce();
        expect(forget).toHaveBeenCalledOnce();
    });

    it("links the Environment to a repository's fastploy.yaml and opens its plan", async () => {
        mocks.repositories.mockResolvedValue({ status: "success", data: [repository("shop", "acme", "trunk")] });
        mocks.linkFile.mockResolvedValueOnce({ status: "error", message: "No fastploy.yaml" });
        mocks.linkFile.mockResolvedValueOnce({ status: "success", data: { stackId: "stack-1" } });
        openMenu([installation("one", "acme")]);
        fireEvent.click(row(/fastploy.yaml/));
        await waitFor(() => expect(row(/^shop/)).toBeTruthy());

        await act(async () => fireEvent.click(row(/^shop/)));
        expect(routing.navigate).not.toHaveBeenCalled();
        await act(async () => fireEvent.click(row(/^shop/)));
        expect(mocks.linkFile).toHaveBeenLastCalledWith("project", {
            environmentId: "env",
            githubAppInstallationId: "one",
            githubRepositoryId: "r-shop",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
            gitBranch: "trunk",
        });
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ href: "/project/env/stacks/stack-1/plan" }),
        );
    });
});

describe("CreateProjectActions without a Project", () => {
    const computes = [
        { id: "c1", name: "Main" },
        { id: "c2", name: "Edge" },
    ];

    it("creates the Project named after the repository with its first App, on the only Compute", async () => {
        mocks.repositories.mockResolvedValue({ status: "success", data: [repository("shop")] });
        openMenu([installation("one", "acme")], true, { computes: [computes[0]] });
        expect(screen.queryByRole("combobox", { name: "Runs on" })).toBeNull();
        fireEvent.click(row(/GitHub Repository/));
        await waitFor(() => expect(row(/^shop/)).toBeTruthy());
        expect(mocks.repositories).toHaveBeenCalledWith(undefined, "env", "one");
        fireEvent.click(row(/^shop/));
        await act(async () => fireEvent.click(row(/^main/)));

        expect(mocks.createProject).toHaveBeenCalledExactlyOnceWith({ name: "shop", computeId: undefined });
        expect(mocks.quick).toHaveBeenCalledWith("new-project", "new-env", expect.objectContaining({ kind: "github" }));
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ href: "/new-project/new-env/new-app/deployments" }),
        );
    });

    it("asks which Compute with several, and removes the Project it made when the App fails", async () => {
        mocks.quick.mockResolvedValueOnce({ status: "error", message: "No access" });
        openMenu([], true, { computes });
        expect(screen.getByRole("combobox", { name: "Runs on" }).textContent).toContain("Main");

        await act(async () => fireEvent.click(row(/Empty App/)));
        expect(routing.navigate).not.toHaveBeenCalled();
        expect(mocks.discardProject).toHaveBeenCalledExactlyOnceWith({ projectId: "new-project" });
        // Nothing is left, so the menu still asks where the next try runs.
        expect(screen.getByRole("combobox", { name: "Runs on" })).toBeTruthy();
        await act(async () => fireEvent.click(row(/Empty App/)));

        expect(mocks.createProject).toHaveBeenCalledTimes(2);
        expect(mocks.createProject).toHaveBeenLastCalledWith({ name: "New Project", computeId: "c1" });
        expect(mocks.quick).toHaveBeenLastCalledWith("new-project", "new-env", { kind: "empty", deploy: false });
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ href: "/new-project/new-env/new-app" }),
        );
        expect(screen.queryByRole("combobox", { name: "Runs on" })).toBeNull();
    });

    it("creates one Project however quickly a source is picked twice", async () => {
        const { promise: created, resolve: create } = Promise.withResolvers<FakeResult>();
        mocks.createProject.mockReturnValue(created);
        openMenu([], true, { computes: [computes[0]] });
        fireEvent.click(row(/Import Compose/));
        fireEvent.click(row(/Import Compose/));
        await act(async () =>
            create({ status: "success", data: { id: "new-project", name: "New Project", environmentId: "new-env" } }),
        );
        expect(mocks.createProject).toHaveBeenCalledTimes(1);
        expect(routing.navigate).toHaveBeenCalledTimes(1);
    });

    it("adds nothing when the Project can't be created", async () => {
        mocks.createProject.mockResolvedValue({
            status: "error",
            message: "Connect a Compute before creating a Project.",
        });
        openMenu([], true, { computes: [computes[0]] });
        await act(async () => fireEvent.click(row(/^Database/)));
        await act(async () => fireEvent.click(row(/^PostgreSQL/)));
        expect(mocks.createProject).toHaveBeenCalledWith({ name: "PostgreSQL", computeId: undefined });
        expect(mocks.template).not.toHaveBeenCalled();
        expect(routing.navigate).not.toHaveBeenCalled();
    });

    it("opens from a link at the page and search it names, also where the menu was already drawn", async () => {
        const menu = (opened: boolean, start?: MenuStart) => (
            <CreateProjectActions
                target={{ computes: [computes[0]] }}
                templates={templateOptions}
                trigger={{ label: "New Project" }}
                opened={opened}
                start={start}
            />
        );
        const { rerender } = render(menu(true, { page: "file" }), { wrapper: routing.wrapper });
        expect(screen.getByRole("dialog", { name: "New Project" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "fastploy.yaml" })).toBeTruthy();

        rerender(menu(false));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        rerender(menu(true, { search: "Import Compose" }));
        expect((input() as HTMLInputElement).value).toBe("Import Compose");
        await waitFor(() => expect(row(/^Import Compose/).getAttribute("aria-selected")).toBe("true"));
        expect(mocks.createProject).not.toHaveBeenCalled();
    });

    it("opens a Compose import on the new Project's canvas", async () => {
        openMenu([], true, { computes: [computes[0]] });
        await act(async () => fireEvent.click(row(/Import Compose/)));
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ href: "/new-project/new-env?import=compose" }),
        );
    });
});
