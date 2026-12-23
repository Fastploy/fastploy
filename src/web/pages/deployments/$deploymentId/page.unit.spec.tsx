import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { DeploymentInfoModel } from "@/shared/model/deployment-info.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";

const mocks = vi.hoisted(() => ({
    crumbs: [] as { name: string; url?: string }[],
    lines: [] as { id: string; timestamp: Date | null; rawTimestamp: string | null; message: string; level: string }[],
    confirm: vi.fn(),
    deploy: vi.fn(),
    appStatus: new Map<string, unknown>(),
    announce: vi.fn(),
}));
vi.mock("@/web/lib/accessibility/live-announcer", async (original) => ({
    ...(await original<typeof import("@/web/lib/accessibility/live-announcer")>()),
    useAnnounce: () => mocks.announce,
}));
vi.mock("@/web/components/breadcrumbs-setter", () => ({
    default: ({ items }: { items: typeof mocks.crumbs }) => {
        mocks.crumbs = items;
        return null;
    },
}));
vi.mock("@/web/pages/project/app/$appId/app-action-buttons", () => ({
    useAppDeploy: () => ({ label: "Redeploy", run: mocks.deploy }),
}));
vi.mock("@/web/lib/hooks/use-deployment-log-stream", () => ({
    useDeploymentLogStream: () => ({ log: { lines: mocks.lines, trimmed: false }, connection: "connected" }),
    friendlyLines: (lines: unknown[]) => lines,
    connectionLabels: { connecting: "Connecting…", connected: "Streaming live", reconnecting: "", disconnected: "" },
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
    useAppStatus: Object.assign(
        (selector: (state: { appStatus: Map<string, unknown> }) => unknown) => selector({ appStatus: mocks.appStatus }),
        { getState: () => ({ appStatus: mocks.appStatus }) },
    ),
    useDeploymentActivity: Object.assign(
        (selector: (state: { activities: unknown[] }) => unknown) => selector({ activities: [] }),
        { getState: () => ({ activities: [], startActivity: vi.fn() }) },
    ),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));

import DeploymentPage from "./page";

const app = createTestApp({
    id: "web",
    name: "web",
    sourceType: "GITHUB",
    gitBranch: "main",
    githubRepositoryOwner: "parcelwise",
    githubRepositoryName: "web",
});
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 11, 22, 39, seconds));
const ids = { this: "11111111-1111-4111-8111-111111111111", before: "22222222-2222-4222-8222-222222222222" };

const deployment = (overrides: Partial<DeploymentInfoModel> = {}): DeploymentInfoModel => ({
    deploymentId: ids.this,
    createdAt: at(8),
    status: "DEPLOYED",
    gitCommit: "a3f9c21e8b0d4c1f9a7e6b5d4c3b2a1908f7e6d5",
    gitCommitMessage: "Add bulk label export\n\nThe export runs in the background.",
    buildMethod: "AUTOMATIC",
    buildSeconds: 71,
    rolloutId: "rollout-1",
    trigger: "push",
    triggeredBy: "Priya Natarajan",
    ...overrides,
});
const before = { deploymentId: ids.before, createdAt: at(0), gitCommit: "58be3a0c11d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6" };

function page(item: DeploymentInfoModel, overrides: Record<string, unknown> = {}) {
    return {
        app: {
            id: "web",
            name: "web",
            projectId: "demo-project",
            projectName: "Parcelwise",
            environmentId: "demo-environment",
            environmentName: "Production",
        },
        deployment: item,
        times: {
            requestedAt: at(8),
            buildStartedAt: at(10),
            buildFinishedAt: at(81),
            rolloutStartedAt: at(81),
            liveAt: at(116),
            rolloutEndedAt: at(116),
        },
        replicas: [
            { server: "fsn-1", replicas: 1, ready: 1 },
            { server: "fsn-2", replicas: 2, ready: 2 },
        ],
        previous: before,
        serving: null,
        ...overrides,
    };
}

let api = createTestApi();

function renderPage(
    item: DeploymentInfoModel,
    {
        overrides = {},
        role = RolePermissionEnum.READWRITE,
    }: { overrides?: Record<string, unknown>; role?: string } = {},
) {
    api = createTestApi();
    api.answer(appContracts.getDeployment, page(item, overrides));
    api.answer(appContracts.getApp, {
        app,
        role,
        everDeployed: true,
        stackMembership: null,
        projectApps: [],
        previewSource: null,
        connectsTo: [],
        usedBy: [],
    });
    api.answer(appContracts.listAppDeployments, [item, { ...before, status: "SHUTDOWN" }]);
    api.answer(appContracts.getDeploymentFileSource, null);
    api.answer(appContracts.rollBackApp, { deploymentId: "33333333-3333-4333-8333-333333333333", message: "Rolling" });
    api.answer(appContracts.cancelAppDeployment, undefined);
    const routing = createTestRouter();
    const wrapper = ({ children }: { children: ReactNode }) => (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
    render(<DeploymentPage deploymentId={ids.this} />, { wrapper });
    return routing;
}

/** What the page says next about `item`, as if its App's live room said it changed. */
async function moveOn(item: DeploymentInfoModel, overrides: Record<string, unknown> = {}) {
    api.answer(appContracts.getDeployment, page(item, overrides));
    api.answer(appContracts.listAppDeployments, [item, { ...before, status: "SHUTDOWN" }]);
    await act(() => api.queryClient.invalidateQueries());
}

beforeEach(() => {
    mocks.lines = [];
    mocks.appStatus = new Map();
    mocks.confirm.mockReset();
    mocks.deploy.mockReset();
    mocks.announce.mockReset();
});
afterEach(cleanup);

describe("a live Deployment", () => {
    it("is titled by its commit and says it is live, with its commit, branch and who pushed it", async () => {
        renderPage(deployment());
        expect(await screen.findByRole("heading", { level: 1, name: "Add bulk label export" })).toBeTruthy();
        expect(screen.getByText("Live", { selector: ".status span" })).toBeTruthy();
        const commit = screen.getByRole("link", { name: /a3f9c21/ });
        expect(commit.getAttribute("href")).toBe(
            "https://github.com/parcelwise/web/commit/a3f9c21e8b0d4c1f9a7e6b5d4c3b2a1908f7e6d5",
        );
        expect(screen.getByText("main")).toBeTruthy();
        expect(screen.getAllByText("Priya Natarajan").length).toBeGreaterThan(0);
        expect(screen.getByText("Push to main")).toBeTruthy();
        expect(mocks.crumbs).toEqual([{ name: "Deployments", url: "/deployments" }, { name: "web · a3f9c21" }]);
    });

    it("times each step: queued, built, rolled out, and when it went live", async () => {
        renderPage(deployment());
        const steps = within(await screen.findByRole("list", { name: "Steps" })).getAllByRole("listitem");
        expect(steps.map((step) => step.textContent)).toEqual(["Queued2s", "Build1m 11s", "Deploy35s", "Live22:40"]);
        expect(steps.map((step) => within(step).getByRole("img").getAttribute("aria-label"))).toEqual([
            "Done",
            "Done",
            "Done",
            "Done",
        ]);
    });

    it("lists its Replicas per Server, Environment, build, how long it took and the Deployment it replaced", async () => {
        renderPage(deployment());
        const details = await screen.findByRole("complementary", { name: "Details" });
        const facts = within(details);
        expect(facts.getByText("fsn-1")).toBeTruthy();
        expect(facts.getByText("fsn-2 2")).toBeTruthy();
        expect(facts.getByRole("link", { name: "Parcelwise · Production" }).getAttribute("href")).toBe(
            "/demo-project/demo-environment",
        );
        expect(facts.getByText("Automatic")).toBeTruthy();
        expect(facts.getByText("1m 48s")).toBeTruthy();
        expect(facts.getByText("Replaced")).toBeTruthy();
        expect(facts.getByRole("link", { name: "58be3a0" }).getAttribute("href")).toBe(`/deployments/${ids.before}`);
    });

    it("rolls back to the Deployment before it once confirmed, and opens the new one's page", async () => {
        mocks.confirm.mockResolvedValue(true);
        const routing = renderPage(deployment());
        fireEvent.click(await screen.findByRole("button", { name: /Roll back/ }));
        await waitFor(() =>
            expect(api.calls.find(({ contract }) => contract === appContracts.rollBackApp)?.params).toEqual({
                appId: "web",
                deploymentId: ids.before,
            }),
        );
        await waitFor(() =>
            expect(routing.router.state.location.pathname).toBe("/deployments/33333333-3333-4333-8333-333333333333"),
        );
    });

    it("redeploys only the latest Deployment, and offers no change to someone who may only read", async () => {
        renderPage(deployment());
        fireEvent.click(await screen.findByRole("button", { name: "Redeploy" }));
        expect(mocks.deploy).toHaveBeenCalled();
        cleanup();
        renderPage(deployment(), { role: RolePermissionEnum.READ });
        await screen.findByRole("heading", { level: 1 });
        expect(screen.queryByRole("button", { name: /Roll back/ })).toBeNull();
    });
});

describe("a Deployment under way", () => {
    it("shows where its rollout is, with a Cancel that asks first", async () => {
        mocks.confirm.mockResolvedValue(true);
        renderPage(deployment({ status: "DEPLOYING" }), {
            overrides: {
                times: { ...page(deployment()).times, liveAt: null, rolloutEndedAt: null },
                replicas: [{ server: "fsn-1", replicas: 3, ready: 2 }],
                serving: before,
            },
        });
        expect(await screen.findByText(/Deploying · 2 of 3 Replicas/)).toBeTruthy();
        expect(screen.getByText("Replaces")).toBeTruthy();
        expect(screen.getByRole("status", { name: "Starting, 2 of 3 ready" })).toBeTruthy();
        const steps = within(screen.getByRole("list", { name: "Steps" }));
        expect(steps.getByRole("img", { name: "Not started" })).toBeTruthy();
        expect(screen.getByText(/Streaming live/)).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() =>
            expect(api.calls.some(({ contract }) => contract === appContracts.cancelAppDeployment)).toBe(true),
        );
    });

    it("tells a screen reader when it moves on, but not the status it opened with", async () => {
        const times = { ...page(deployment()).times, liveAt: null, rolloutEndedAt: null };
        renderPage(deployment({ status: "DEPLOYING" }), { overrides: { times } });
        await screen.findByText(/Deploying/, { selector: ".status span" });
        expect(mocks.announce).not.toHaveBeenCalled();
        await moveOn(deployment());
        await waitFor(() => expect(mocks.announce).toHaveBeenCalledWith("web: Live"));
        expect(mocks.announce).toHaveBeenCalledTimes(1);
    });
});

describe("a failed Deployment", () => {
    it("says why, what still serves, and jumps to the log's failure", async () => {
        mocks.lines = [
            { id: "1", timestamp: at(9), rawTimestamp: at(9).toISOString(), message: "npm test", level: "info" },
            { id: "2", timestamp: at(9), rawTimestamp: null, message: "2 tests failed", level: "error" },
        ];
        renderPage(
            deployment({ status: "ERROR", buildSeconds: undefined, errorMessage: "Build failed.\nnpm test exited 1" }),
            { overrides: { serving: before, replicas: [] } },
        );
        expect(await screen.findByText("Build failed · still serving the previous Deployment")).toBeTruthy();
        expect(screen.getByText("npm test exited 1")).toBeTruthy();
        expect(screen.getByText("Failed in Build")).toBeTruthy();
        expect(screen.getByRole("link", { name: "View previous" }).getAttribute("href")).toBe(
            `/deployments/${ids.before}`,
        );
        expect(screen.getByText("Not built")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Show failures" }));
    });

    it("clears a search that hides the failure before it jumps to it", async () => {
        mocks.lines = [
            { id: "1", timestamp: at(9), rawTimestamp: null, message: "npm test", level: "info" },
            { id: "2", timestamp: at(9), rawTimestamp: null, message: "2 tests failed", level: "error" },
        ];
        renderPage(deployment({ status: "ERROR", errorMessage: "Build failed." }), { overrides: { replicas: [] } });
        const log = await screen.findByRole("log");
        const search = screen.getByRole("searchbox", { name: "Search the log" });
        fireEvent.change(search, { target: { value: "npm" } });
        expect(log.textContent).not.toContain("tests failed");
        fireEvent.click(screen.getByRole("button", { name: "Show failures" }));
        expect((search as HTMLInputElement).value).toBe("");
        expect(log.textContent).toContain("2 tests failed");
    });
});

describe("the log", () => {
    it("finds lines by search, counts them, and turns wrapping off", async () => {
        mocks.lines = [
            { id: "1", timestamp: at(9), rawTimestamp: null, message: "npm ci", level: "info" },
            { id: "2", timestamp: at(10), rawTimestamp: null, message: "next build", level: "info" },
        ];
        renderPage(deployment());
        const log = await screen.findByRole("log", { name: "Build and deploy log" });
        expect(screen.getByText("2 lines")).toBeTruthy();
        fireEvent.change(screen.getByRole("searchbox", { name: "Search the log" }), { target: { value: "NEXT" } });
        expect(within(log).queryByText("npm ci")).toBeNull();
        expect(within(log).getByText("next build")).toBeTruthy();
        fireEvent.change(screen.getByRole("searchbox", { name: "Search the log" }), { target: { value: "deploy" } });
        expect(within(log).getByText("No lines match “deploy”")).toBeTruthy();
        const wrap = screen.getByRole("button", { name: "Wrap lines" });
        fireEvent.click(wrap);
        expect(wrap.getAttribute("aria-pressed")).toBe("false");
        expect(log.className).toContain("wrap-off");
    });
});

it("says when there is no such Deployment", async () => {
    api = createTestApi();
    api.answer(appContracts.getDeployment, new ApiProblem(404, { title: "That Deployment doesn't exist." }));
    const routing = createTestRouter();
    render(<DeploymentPage deploymentId={ids.this} />, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <api.wrapper>{children}</api.wrapper>
            </routing.wrapper>
        ),
    });
    expect(await screen.findByText("Deployment not found.")).toBeTruthy();
});

it("reads its App again when that read failed", async () => {
    renderPage(deployment());
    cleanup();
    const answers = api;
    const routing = createTestRouter();
    answers.answer(appContracts.getApp, new ApiProblem(409, { title: "The App couldn't be read" }));
    answers.queryClient.clear();
    render(<DeploymentPage deploymentId={ids.this} />, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <answers.wrapper>{children}</answers.wrapper>
            </routing.wrapper>
        ),
    });
    expect(await screen.findByText("The App couldn't be read")).toBeTruthy();
    const reads = answers.calls.filter(({ contract }) => contract === appContracts.getApp).length;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
        expect(answers.calls.filter(({ contract }) => contract === appContracts.getApp)).toHaveLength(reads + 1),
    );
});
