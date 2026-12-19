import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { PendingAppChange } from "@/shared/contracts/app/projects";
import type { StagedChange } from "@/shared/model/staged-change.model";
import { useAppStatus, useConfirmDialog, useDeploymentActivity } from "@/web/lib/states/zustand.states";
import ProjectDeployBar from "./project-deploy-bar";

const mocks = vi.hoisted(() => ({
    deploy: vi.fn(),
    staged: vi.fn(),
    discard: vi.fn(),
    cancel: vi.fn(),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: {
        fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined),
    },
}));

type FakeResult = { status: string; data?: unknown; message?: string };
type Input = {
    params: { projectId: string; appId: string; deploymentId: string };
    body: { environmentId: string; appIds: string[]; keys?: string[] };
};
/** The fakes answer `{ status, data }` or `{ status, message }`; a failure becomes the problem the API would throw. */
async function answer(result: Promise<FakeResult>) {
    const { status, data, message } = await result;
    if (status !== "success") throw new Error(message ?? "refused");
    return data;
}
vi.mock("@/web/lib/api/use-api", () => ({
    useApiMutation: ({ path }: { path: string }) => ({
        mutateAsync: async ({ params, body }: Input) => {
            if (path.endsWith("/changes/deploy"))
                return answer(mocks.deploy(params.projectId, body.environmentId, body.appIds));
            if (path.endsWith("/cancel")) return answer(mocks.cancel(params.appId, params.deploymentId));
            return answer(mocks.discard(params.appId, body.keys));
        },
    }),
}));
const api = vi.hoisted(() => ({
    client: {
        call: async (
            _contract: unknown,
            input: { params: { projectId: string }; query: { environmentId: string; appIds: string[] } },
        ) => {
            const { status, data, message } = (await mocks.staged(
                input.params.projectId,
                input.query.environmentId,
                input.query.appIds,
            )) as { status: string; data?: unknown; message?: string };
            if (status !== "success") throw new Error(message);
            return data;
        },
    },
}));
vi.mock("@/web/lib/api/api-provider", () => ({ useApiContext: () => api }));
afterEach(cleanup);

/** "N changes" opens the menu of what isn't deployed yet; its Review opens the dialog. */
function openChangesMenu() {
    fireEvent.keyDown(screen.getByRole("button", { name: /^Review \d+ changes?$/ }), { key: "ArrowDown" });
}
function openReviewDialog() {
    openChangesMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Review changes" }));
}
/** As openReviewDialog, waiting for the staged changes the dialog loads. */
async function openReviewDialogAndLoad() {
    openChangesMenu();
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Review changes" })));
}

it("keeps the terminal status when a build finishes before the deploy request returns", async () => {
    const finish = Promise.withResolvers<unknown>();
    mocks.deploy.mockReturnValue(finish.promise);
    useAppStatus.getState().setAppStatus([]);
    useDeploymentActivity.setState({ activities: [] });
    render(
        <ProjectDeployBar
            apps={[]}
            projectId="project"
            projectName="Project"
            environmentId="env"
            changes={[{ appId: "app", name: "API", changes: ["New App"], isNew: true }]}
            onOpenDeployment={vi.fn()}
            onSelectApp={vi.fn()}
        />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Deploy/ }));
    await act(async () => {
        useAppStatus.getState().updateAppStatus({
            appId: "app",
            appName: "API",
            projectId: "project",
            projectName: "Project",
            environmentId: "env-1",
            deploymentId: "release",
            deploymentStatus: "ERROR",
            hasDeployment: false,
        });
        finish.resolve({ status: "success", data: [{ appId: "app", name: "API", deploymentId: "release" }] });
    });
    expect(useAppStatus.getState().appStatus.get("app")?.deploymentStatus).toBe("ERROR");
    expect(useDeploymentActivity.getState().activities[0].status).toBe("ERROR");
    expect(screen.getByText(/1 failed/)).toBeTruthy();
    expect(screen.queryByText(/Deploying 1/)).toBeNull();
});

const liveStatus = (appId: string, deploymentStatus: "BUILDING" | "DEPLOYED", deploymentId: string) => ({
    appId,
    appName: appId,
    projectId: "project",
    projectName: "Project",
    environmentId: "env-1",
    deploymentId,
    deploymentStatus,
    hasDeployment: true,
});

function renderBar(
    changes: PendingAppChange[] = [
        { appId: "api", name: "API", changes: ["Image"], isNew: false },
        { appId: "web", name: "Web", changes: ["Replicas", "Port"], isNew: false },
    ],
) {
    const onOpenDeployment = vi.fn();
    const onSelectApp = vi.fn();
    const view = render(
        <ProjectDeployBar
            apps={[]}
            projectId="project"
            projectName="Project"
            environmentId="env"
            changes={changes}
            onOpenDeployment={onOpenDeployment}
            onSelectApp={onSelectApp}
        />,
    );
    return { ...view, onOpenDeployment, onSelectApp };
}

describe("Project deploy bar", () => {
    beforeEach(() => {
        mocks.deploy.mockReset();
        mocks.staged.mockResolvedValue({ status: "success", data: {} });
        useAppStatus.getState().setAppStatus([]);
        useDeploymentActivity.setState({ activities: [] });
    });
    afterEach(() => vi.useRealTimers());

    it("renders nothing without pending changes", () => {
        const { container } = renderBar([]);
        expect(container.innerHTML).toBe("");
    });

    it("deploys only the Apps left selected in review, then follows each one", async () => {
        mocks.deploy.mockResolvedValue({
            status: "success",
            data: [
                { appId: "web", name: "Web", deploymentId: "web-release" },
                { name: "Worker", error: "Compute is offline." },
            ],
        });
        const { onOpenDeployment } = renderBar();
        expect(screen.getByText((_, element) => element?.textContent === "2 Apps to deploy")).toBeTruthy();
        openReviewDialog();
        expect(screen.getByRole("dialog", { name: "Deploy changes" })).toBeTruthy();
        expect(screen.getByText("Replicas · Port")).toBeTruthy();
        fireEvent.click(screen.getByRole("checkbox", { name: /API/ }));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Deploy 1 App" })));
        expect(mocks.deploy).toHaveBeenCalledWith("project", "env", ["web"]);
        expect(useAppStatus.getState().appStatus.get("web")?.deploymentStatus).toBe("PENDING");
        expect(useDeploymentActivity.getState().activities[0]).toMatchObject({ appId: "web", status: "PENDING" });
        expect(screen.getByText("Deploying 2 Apps · 0 of 2 running")).toBeTruthy();
        fireEvent.keyDown(screen.getByRole("button", { name: /Deploying/ }), { key: "ArrowDown" });
        expect(screen.getByText("Queued")).toBeTruthy();
        act(() => useAppStatus.getState().updateAppStatus(liveStatus("web", "BUILDING", "web-release")));
        expect(screen.getByText("Building")).toBeTruthy();
        expect(screen.getByText("Compute is offline.")).toBeTruthy();
        fireEvent.click(screen.getByText("Web"));
        expect(onOpenDeployment).toHaveBeenCalledWith("web", "web-release");

        act(() => useAppStatus.getState().updateAppStatus(liveStatus("web", "DEPLOYED", "web-release")));
        expect(screen.getByText("1 failed · 1 running")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
        expect(screen.getByText((_, element) => element?.textContent === "2 Apps to deploy")).toBeTruthy();
    });

    it("deploys every change on Shift+Enter and hides the pill once all are live", async () => {
        vi.useFakeTimers();
        mocks.deploy.mockResolvedValue({
            status: "success",
            data: [{ appId: "api", name: "API", deploymentId: "api-release" }],
        });
        renderBar([{ appId: "api", name: "API", changes: ["Image"], isNew: false }]);
        expect(screen.getByRole("button", { name: /^Deploy/ }).textContent).toContain("Deploy");
        await act(async () => fireEvent.keyDown(document.body, { key: "Enter", shiftKey: true }));
        expect(mocks.deploy).toHaveBeenCalledWith("project", "env", ["api"]);
        // One App's deploy is cancelled from that App's header, not from the pill too.
        expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
        act(() => useAppStatus.getState().updateAppStatus(liveStatus("api", "DEPLOYED", "api-release")));
        expect(screen.getByText("1 App running")).toBeTruthy();
        fireEvent.keyDown(screen.getByRole("button", { name: /1 App running/ }), { key: "ArrowDown" });
        expect(screen.getByText("Running")).toBeTruthy();
        act(() => {
            vi.advanceTimersByTime(5000);
        });
        expect(screen.getByText((_, element) => element?.textContent === "1 App to deploy")).toBeTruthy();
    });

    it("cancels the deploys still going, after asking, and shows them as cancelled", async () => {
        mocks.deploy.mockResolvedValue({
            status: "success",
            data: [
                { appId: "api", name: "API", deploymentId: "api-release" },
                { appId: "web", name: "Web", deploymentId: "web-release" },
            ],
        });
        mocks.cancel.mockResolvedValue({ status: "success", message: "Deployment cancelled" });
        const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        useConfirmDialog.setState({ openConfirmDialog: confirm });
        renderBar();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Deploy 2 Apps" })));
        act(() => useAppStatus.getState().updateAppStatus(liveStatus("web", "DEPLOYED", "web-release")));

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
        expect(confirm).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Cancel the deploy of API?", destructive: true }),
        );
        expect(mocks.cancel).not.toHaveBeenCalled();

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
        expect(mocks.cancel).toHaveBeenCalledTimes(1);
        expect(mocks.cancel).toHaveBeenCalledWith("api", "api-release");

        act(() =>
            useAppStatus.getState().updateAppStatus({
                ...liveStatus("api", "BUILDING", "api-release"),
                deploymentStatus: "CANCELLED",
            }),
        );
        expect(screen.getByText("1 cancelled · 1 running")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    });

    it("lists what isn't deployed yet, one row per App that opens it", () => {
        const { onSelectApp } = renderBar();
        openChangesMenu();
        expect(screen.getByText("Not deployed yet")).toBeTruthy();
        fireEvent.click(screen.getByRole("menuitem", { name: /^Web\s*Replicas · Port$/ }));
        expect(onSelectApp).toHaveBeenCalledWith("web");
    });

    it("finds a change past seven, as the design's menus do, and counts them all", () => {
        renderBar(
            Array.from({ length: 8 }, (_, index) => ({
                appId: `app-${index}`,
                name: `App ${index}`,
                changes: [index === 5 ? "Memory limit" : "Image"],
                isNew: false,
            })),
        );
        openChangesMenu();
        expect(screen.getByText("Not deployed yet").textContent).toBe("Not deployed yet · 8");
        fireEvent.change(screen.getByRole("textbox", { name: "Find a change" }), { target: { value: "memory" } });
        expect(screen.getAllByRole("menuitem").map(({ textContent }) => textContent)).toEqual([
            "App 5Memory limit",
            "Review changes",
            "Discard all 8 changes",
        ]);
        fireEvent.change(screen.getByRole("textbox", { name: "Find a change" }), { target: { value: "nothing" } });
        expect(screen.getByText("Nothing matches “nothing”")).toBeTruthy();
    });

    it("has no filter for seven changes or fewer", () => {
        renderBar();
        openChangesMenu();
        expect(screen.queryByRole("textbox", { name: "Find a change" })).toBeNull();
        expect(screen.getByText("Not deployed yet").textContent).toBe("Not deployed yet");
    });

    it("never deploys an App that can't deploy as it is, and names its problem", async () => {
        mocks.deploy.mockResolvedValue({ status: "success", data: [{ appId: "web", name: "Web" }] });
        const problem = "olddb.DATABASE_URL can't be read: Configure the database TCP port in App ports.";
        renderBar([
            { appId: "reports", name: "Reports", changes: [], isNew: true, problem },
            { appId: "web", name: "Web", changes: ["Port"], isNew: false },
        ]);
        openChangesMenu();
        expect(screen.getByRole("menuitem", { name: `Reports${problem}` })).toBeTruthy();
        fireEvent.click(screen.getByRole("menuitem", { name: "Review changes" }));
        expect(screen.getByText(`Can't deploy: ${problem}`)).toBeTruthy();
        const reports = screen.getByRole("checkbox", { name: /Reports/ });
        expect(reports.getAttribute("data-state")).toBe("unchecked");
        expect(reports.hasAttribute("disabled")).toBe(true);
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Deploy 1 App" })));
        expect(mocks.deploy).toHaveBeenCalledWith("project", "env", ["web"]);
    });

    it("lists every service added to the canvas and deploys them with one Deploy, but not an App without a source", async () => {
        mocks.deploy.mockResolvedValue({
            status: "success",
            data: [
                { appId: "db", name: "PostgreSQL", deploymentId: "d1" },
                { appId: "web", name: "web", deploymentId: "d2" },
            ],
        });
        renderBar([
            { appId: "db", name: "PostgreSQL", changes: ["New App"], isNew: true },
            { appId: "web", name: "web", changes: ["New App"], isNew: true },
            { appId: "empty", name: "New App", changes: [], isNew: true, problem: "Choose a source first." },
        ]);
        openChangesMenu();
        expect(screen.getByRole("menuitem", { name: "PostgreSQLNew App" })).toBeTruthy();
        expect(screen.getByRole("menuitem", { name: "webNew App" })).toBeTruthy();
        expect(screen.getByRole("menuitem", { name: "New AppChoose a source first." })).toBeTruthy();
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Deploy 3 Apps" })));
        expect(mocks.deploy).toHaveBeenCalledWith("project", "env", ["db", "web"]);
    });

    it("discards every deployed App's changes from the menu, after asking", async () => {
        const confirm = vi.fn().mockResolvedValue(true);
        useConfirmDialog.setState({ openConfirmDialog: confirm });
        mocks.discard.mockReset().mockResolvedValue({ status: "success", data: [] });
        renderBar([
            { appId: "api", name: "API", changes: ["Image"], isNew: false },
            { appId: "web", name: "Web", changes: ["Port"], isNew: false },
            { appId: "new", name: "New", changes: ["New App"], isNew: true },
        ]);
        openChangesMenu();
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes" })));
        expect(confirm).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Discard the changes to 2 Apps?", destructive: true }),
        );
        expect(mocks.discard.mock.calls).toEqual([
            ["api", undefined],
            ["web", undefined],
        ]);
    });

    it("stays on the bar when the deploy request fails", async () => {
        mocks.deploy.mockResolvedValue({ status: "error", message: "No" });
        renderBar();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Deploy 2 Apps" })));
        expect(screen.getByText((_, element) => element?.textContent === "2 Apps to deploy")).toBeTruthy();
    });
});

const change = (key: string, label: string, extra: Partial<StagedChange> = {}): StagedChange => ({
    key,
    label,
    kind: "changed",
    discardable: true,
    destructive: false,
    ...extra,
});

describe("Review", () => {
    const cpu = change("setting:cpuLimit", "CPU cap", { before: "0.5 cores", after: "1 core" });
    const variable = change("variable:API_KEY", "Variable API_KEY");
    const volume = change("volume:v1", "Volume /data", { kind: "added", after: "/data · 10 GB", destructive: true });
    const shared = change("shared:REGION", "Shared variable REGION", { discardable: false });

    beforeEach(() => {
        mocks.staged.mockReset();
        mocks.discard.mockReset();
    });

    const openReview = async (details: Record<string, StagedChange[]>) => {
        mocks.staged.mockResolvedValue({ status: "success", data: details });
        renderBar([
            { appId: "api", name: "API", changes: ["Scale", "Variables"], isNew: false },
            { appId: "web", name: "Web", changes: ["New App"], isNew: true },
        ]);
        await openReviewDialogAndLoad();
    };

    it("shows each App's changes old → new, variables by name only, and new Apps as new", async () => {
        const loading = Promise.withResolvers<unknown>();
        mocks.staged.mockReturnValue(loading.promise);
        renderBar([{ appId: "api", name: "API", changes: ["Scale"], isNew: false }]);
        openReviewDialog();
        expect(screen.getByText("Loading changes…")).toBeTruthy();
        expect(mocks.staged).toHaveBeenCalledWith("project", "env", ["api"]);
        await act(async () => loading.resolve({ status: "success", data: { api: [cpu, variable, shared] } }));

        expect(screen.getByText("CPU cap")).toBeTruthy();
        expect(screen.getByText("0.5 cores").className).toContain("line-through");
        expect(screen.getByText("1 core")).toBeTruthy();
        expect(screen.getByText("Variable API_KEY").nextElementSibling?.textContent).toBe("Changed");
        expect(screen.getByRole("button", { name: "Discard CPU cap" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Discard Shared variable REGION" })).toBeNull();
    });

    it("says New App for an App that never deployed and shows only the summary without details", async () => {
        await openReview({ api: [] });
        expect(screen.getByText("New App")).toBeTruthy();
        expect(screen.getByText("Scale · Variables")).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Show changes/ })).toBeNull();
        expect(screen.queryByRole("button", { name: "Discard all" })).toBeNull();
    });

    it("discards one change and keeps what is left", async () => {
        await openReview({ api: [cpu, variable] });
        mocks.discard.mockResolvedValue({ status: "success", data: [variable] });

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard CPU cap" })));

        expect(mocks.discard).toHaveBeenCalledWith("api", ["setting:cpuLimit"]);
        expect(screen.queryByText("CPU cap")).toBeNull();
        expect(screen.getByText("Variable API_KEY")).toBeTruthy();
    });

    it("asks before deleting what was added since, and discards an App's whole set at once", async () => {
        const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        useConfirmDialog.setState({ openConfirmDialog: confirm });
        await openReview({ api: [volume, cpu] });

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard Volume /data" })));
        expect(confirm).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Discard Volume /data?", destructive: true }),
        );
        expect(mocks.discard).not.toHaveBeenCalled();

        mocks.discard.mockResolvedValue({ status: "success", data: [] });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard all" })));
        expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Discard every change to API?" }));
        expect(mocks.discard).toHaveBeenCalledWith("api", undefined);
        expect(screen.queryByText("Volume /data")).toBeNull();
    });

    it("keeps the changes when a discard fails or the details cannot load", async () => {
        await openReview({ api: [cpu] });
        mocks.discard.mockResolvedValue({ status: "error", message: "No" });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Discard CPU cap" })));
        expect(screen.getByText("CPU cap")).toBeTruthy();

        cleanup();
        mocks.staged.mockRejectedValue(new Error("offline"));
        renderBar([{ appId: "api", name: "API", changes: ["Scale"], isNew: false }]);
        await openReviewDialogAndLoad();
        expect(screen.getByText("Scale")).toBeTruthy();
        expect(screen.queryByText("Loading changes…")).toBeNull();
    });
});
