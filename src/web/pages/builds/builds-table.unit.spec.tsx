import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { GlobalBuildJobModel } from "@/shared/model/global-build-job.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { type Filters, NO_FILTERS } from "../deployments/deployments-filters";

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(),
    remove: vi.fn(),
    activities: [] as unknown[],
    writeAccess: vi.fn(),
    logs: vi.fn(),
    clear: vi.fn(),
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
    useDeploymentActivity: (selector: (state: { activities: unknown[] }) => unknown) =>
        selector({ activities: mocks.activities }),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
vi.mock("@/web/lib/permissions/use-permissions", () => ({
    usePermissions: () => ({ permissions: { canWriteApp: mocks.writeAccess } }),
}));
vi.mock("./build-logs-dialog", () => ({
    BuildLogsDialog: ({ build, onClose }: { build?: unknown; onClose: () => void }) => {
        mocks.logs(build);
        return build ? (
            <button type="button" onClick={onClose}>
                Close logs
            </button>
        ) : null;
    },
}));

import BuildsTable from "./builds-table";

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
const build = (name: string, overrides: Partial<GlobalBuildJobModel> = {}): GlobalBuildJobModel => ({
    name,
    startTime: hoursAgo(1),
    completionTime: hoursAgo(0.5),
    status: "SUCCEEDED",
    gitCommit: "abcdef123",
    gitCommitMessage: `Commit ${name}`,
    deploymentId: `deployment-${name}`,
    appId: `app-${name}`,
    projectId: "project",
    appName: `App ${name}`,
    projectName: "Project",
    environmentId: "env",
    environmentName: "Production",
    computeId: "compute",
    computeName: "Primary",
    ...overrides,
});
/** What `GET /builds` answers; a test changes it, or answers a problem, before the next read. */
let listed: unknown;
let api = createTestApi();
const reads = () => api.calls.filter(({ contract }) => contract === appContracts.listBuilds).length;
const renderBuilds = (builds: GlobalBuildJobModel[], available = true, filters: Filters = NO_FILTERS) => {
    listed = { builds, available };
    const routing = createTestRouter("/builds");
    const wrapper = ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>
                <TooltipProvider>{children}</TooltipProvider>
            </api.wrapper>
        </routing.wrapper>
    );
    return render(<BuildsTable filters={filters} onClear={mocks.clear} />, { wrapper });
};
const row = (text: string) => within(screen.getByText(text).closest("li") as HTMLElement);

beforeEach(() => {
    vi.resetAllMocks();
    api = createTestApi();
    api.answer(appContracts.listBuilds, () => listed);
    api.answer(appContracts.stopBuild, ({ params }) => {
        mocks.remove(params.buildId);
        return undefined;
    });
    mocks.activities = [];
    localStorage.clear();
    sessionStorage.clear();
});
afterEach(cleanup);

const kpi = (label: string) =>
    within(screen.getByRole("region", { name: "Build metrics" })).getByText(label).parentElement?.textContent;

it("sums up builds in progress, recent failures and the weekly built rate as KPIs", async () => {
    renderBuilds([
        build("running", { status: "RUNNING", completionTime: undefined }),
        build("queued", { status: "PENDING", completionTime: undefined }),
        build("failed", { status: "FAILED" }),
        build("deploy-failed", { deploymentFailed: true }),
        build("old-failure", { status: "FAILED", startTime: hoursAgo(48) }),
        build("ok"),
        build("ancient", { startTime: hoursAgo(24 * 30) }),
    ]);
    await screen.findByText("App running");
    // A build whose deploy failed counts as the Failed its badge says.
    expect(kpi("In progress")).toBe("In progress2Queued or building");
    // A build whose deploy failed counts as the Failed its row says, and the line under it names the Apps.
    expect(kpi("Failed in last 24 hours")).toBe("Failed in last 24 hours2App failed, App deploy-failed");
    expect(kpi("Succeeded in last 7 days")).toBe("Succeeded in last 7 days25%1 of 4 builds succeeded");
    expect(row("App running").getByText("Building")).toBeTruthy();
    expect(row("App queued").getByText("Queued")).toBeTruthy();
    expect(row("App ok").getByText("Built")).toBeTruthy();
});

it("shows a dash without finished builds, and only an empty state when builds could not load", async () => {
    const { unmount } = renderBuilds([]);
    expect(await screen.findByText("No builds yet")).toBeTruthy();
    expect(kpi("Succeeded in last 7 days")).toBe("Succeeded in last 7 days—No builds finished");
    unmount();
    renderBuilds([], false);
    expect(await screen.findByText("Builds could not load")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Build metrics" })).toBeNull();
});

it("shows App context, deleted Apps and durations", async () => {
    renderBuilds([
        build("live"),
        build("gone", { orphaned: true, buildMethod: "DOCKERFILE" }),
        build("unknown", { status: "UNKNOWN" }),
    ]);
    await screen.findByText("App live");
    expect(row("App live").getByText("Project · Production").getAttribute("title")).toBe(
        "Project · Production · Primary",
    );
    // The id of a deleted App waits in its tooltip.
    expect(screen.queryByText("app-gone")).toBeNull();
    expect(row("Deleted App").getByText("Deleted App").getAttribute("title")).toBe("app-gone");
    expect(row("Deleted App").getByText("Dockerfile")).toBeTruthy();
    expect(row("App unknown").getByText("—")).toBeTruthy();
});

it("offers Stop only for in-flight Builds the user can change, and stops after confirmation", async () => {
    mocks.writeAccess.mockImplementation((appId: string) => appId !== "app-readonly");
    mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    renderBuilds([
        build("pending", { status: "PENDING", completionTime: undefined }),
        build("readonly", { status: "RUNNING" }),
        build("done", { deploymentId: "" }),
    ]);
    await screen.findByText("App pending");
    expect(row("App readonly").queryByRole("button", { name: "Stop" })).toBeNull();
    expect(row("App done").queryByRole("button", { name: "Logs" })).toBeNull();
    const stop = row("App pending").getByRole("button", { name: "Stop" });
    fireEvent.click(stop);
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
    expect(mocks.remove).not.toHaveBeenCalled();
    // Stopping makes the list stale, and the next read no longer has it.
    listed = { builds: [build("done", { deploymentId: "" })], available: true };
    fireEvent.click(stop);
    await waitFor(() => expect(screen.queryByText("App pending")).toBeNull());
    expect(mocks.remove).toHaveBeenCalledWith("pending");
});

it("opens and closes Build logs", async () => {
    renderBuilds([build("live")]);
    await screen.findByText("App live");
    fireEvent.click(row("App live").getByRole("button", { name: "Logs" }));
    expect(mocks.logs).toHaveBeenLastCalledWith(expect.objectContaining({ deploymentId: "deployment-live" }));
    fireEvent.click(screen.getByRole("button", { name: "Close logs" }));
    expect(mocks.logs).toHaveBeenLastCalledWith(undefined);
});

it("keeps the current list when a read fails, and shows newer builds on the next one", async () => {
    renderBuilds([build("old")]);
    await screen.findByText("App old");
    listed = new ApiProblem(503, { detail: "Compute offline" });
    await act(() => api.queryClient.refetchQueries());
    expect(screen.getByText("App old")).toBeTruthy();
    listed = { builds: [build("new")], available: true };
    await act(() => api.queryClient.refetchQueries());
    expect(await screen.findByText("App new")).toBeTruthy();
});

it("reads the builds again when deployment activity is reported, and not again for the same deploys", async () => {
    mocks.activities = [{ deploymentId: "d1", status: "BUILDING", appName: "API" }];
    const view = renderBuilds([build("old")]);
    await screen.findByText("App old");
    await waitFor(() => expect(reads()).toBeGreaterThan(0));
    const before = reads();
    mocks.activities = [{ deploymentId: "d1", status: "BUILDING", appName: "API renamed" }];
    view.rerender(<BuildsTable filters={NO_FILTERS} onClear={mocks.clear} />);
    expect(reads()).toBe(before);
    mocks.activities = [{ deploymentId: "d1", status: "DEPLOYING", appName: "API renamed" }];
    view.rerender(<BuildsTable filters={NO_FILTERS} onClear={mocks.clear} />);
    await waitFor(() => expect(reads()).toBe(before + 1));
});

it("names the build method Automatic or Dockerfile", async () => {
    renderBuilds([build("auto", { buildMethod: "RAILPACK" }), build("file", { buildMethod: "DOCKERFILE" })]);
    await screen.findByText("App auto");
    expect(row("App auto").getByText("Automatic")).toBeTruthy();
    expect(row("App file").getByText("Dockerfile")).toBeTruthy();
});

it("keeps the Builds the page's search and pickers choose, and offers to clear them when none match", async () => {
    const builds = [
        build("web", { gitCommitMessage: "Show delivery dates" }),
        build("api", { projectId: "other", environmentId: "other-env" }),
    ];
    const { unmount } = renderBuilds(builds, true, { ...NO_FILTERS, search: "delivery" });
    await screen.findByText("App web");
    expect(screen.queryByText("App api")).toBeNull();
    unmount();
    renderBuilds(builds, true, { ...NO_FILTERS, projectId: "other" });
    await screen.findByText("App api");
    expect(screen.queryByText("App web")).toBeNull();
    cleanup();
    renderBuilds(builds, true, { ...NO_FILTERS, search: "nothing like it" });
    fireEvent.click(await screen.findByRole("button", { name: "Clear filters" }));
    expect(mocks.clear).toHaveBeenCalledOnce();
});

it("shows 25 Builds, then 25 more on Load more", async () => {
    renderBuilds(Array.from({ length: 30 }, (_, index) => build(`b${index}`)));
    await screen.findByText("App b0");
    expect(screen.getAllByRole("listitem")).toHaveLength(25);
    expect(screen.getByText("Showing 25 of 30")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(30);
});

it("says when the Builds could not load, and reads them again on Try again", async () => {
    listed = new ApiProblem(503, { detail: "Compute offline" });
    const routing = createTestRouter("/builds");
    render(<BuildsTable filters={NO_FILTERS} onClear={mocks.clear} />, {
        wrapper: ({ children }: { children: ReactNode }) => (
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>{children}</TooltipProvider>
                </api.wrapper>
            </routing.wrapper>
        ),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    listed = { builds: [build("back")], available: true };
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("App back")).toBeTruthy();
});

it("counts the metrics over the Project picked, not over the search", async () => {
    renderBuilds(
        [
            build("web", { status: "RUNNING", completionTime: undefined }),
            build("api", { status: "RUNNING", completionTime: undefined, projectId: "other" }),
        ],
        true,
        { ...NO_FILTERS, projectId: "project", search: "nothing like it" },
    );
    await screen.findByText("No builds match");
    expect(kpi("In progress")).toBe("In progress1Queued or building");
});
