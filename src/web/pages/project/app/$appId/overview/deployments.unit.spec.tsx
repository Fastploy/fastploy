import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { CanvasPanelContext } from "@/web/lib/states/canvas-panel.context";
import BuildsTab from "./deployments";

const mocks = vi.hoisted(() => ({
    history: vi.fn(),
    confirm: vi.fn(),
    rollBack: vi.fn(),
    fileSource: vi.fn(),
    search: { value: "" },
    activities: [] as { appId: string; deploymentId: string }[],
    appStatus: new Map<string, unknown>(),
    deploy: vi.fn(),
}));
vi.mock("../app-action-buttons", () => ({
    useAppDeploy: () => ({ label: "Deploy changes", run: mocks.deploy }),
}));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (selector: (state: { openConfirmDialog: typeof mocks.confirm }) => unknown) =>
        selector({ openConfirmDialog: mocks.confirm }),
    useAppStatus: Object.assign(
        (selector: (state: { appStatus: Map<string, unknown> }) => unknown) => selector({ appStatus: mocks.appStatus }),
        { getState: () => ({ appStatus: mocks.appStatus }) },
    ),
    useDeploymentActivity: Object.assign(
        (selector: (state: { activities: typeof mocks.activities }) => unknown) =>
            selector({ activities: mocks.activities }),
        { getState: () => ({ activities: mocks.activities }) },
    ),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
vi.mock("@/web/components/custom/build-logs-streamed", () => ({
    default: ({ deploymentId }: { deploymentId: string }) => <div>build log {deploymentId}</div>,
}));
vi.mock("@/web/components/custom/logs-streamed", () => ({ default: () => <div>runtime log</div> }));

const gitApp = createTestApp({ sourceType: "GITHUB" });
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
/** The App's API: each route answers what its mock gives, a value or an `ApiProblem`. */
let api = createTestApi();
let routing = createTestRouter();
const historyReads = () => api.calls.filter(({ contract }) => contract === appContracts.listAppDeployments).length;

function Providers({ children }: { children: ReactNode }) {
    return (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}

function renderTab(
    { app = gitApp, role = RolePermissionEnum.READWRITE }: { app?: AppExtendedModel; role?: RolePermissionEnum } = {},
    panel?: { expanded: boolean; setExpanded: (expanded: boolean) => void },
) {
    routing = createTestRouter(`/demo-project/demo-environment/demo-app/deployments?${mocks.search.value}`);
    return render(
        <CanvasPanelContext.Provider value={panel ?? null}>
            <TooltipProvider>
                <BuildsTab app={app} role={role} />
            </TooltipProvider>
        </CanvasPanelContext.Provider>,
        { wrapper: Providers },
    );
}
const openMenu = (row: HTMLElement) =>
    fireEvent.pointerDown(within(row).getByRole("button", { name: "Deployment options" }), {
        button: 0,
        ctrlKey: false,
    });

beforeEach(() => {
    mocks.deploy.mockClear();
    api = createTestApi();
    api.answer(appContracts.listAppDeployments, () => mocks.history());
    api.answer(appContracts.rollBackApp, ({ params }) => mocks.rollBack(params.appId, params.deploymentId));
    api.answer(appContracts.getDeploymentFileSource, ({ params }) =>
        mocks.fileSource(params.appId, params.deploymentId),
    );
    mocks.search.value = "";
    mocks.fileSource.mockResolvedValue(null);
    mocks.history.mockResolvedValue([
        {
            deploymentId: "d3",
            status: "BUILDING",
            createdAt: minutesAgo(1),
            gitCommit: "abcdef1234",
            gitCommitMessage: "Add search",
        },
        {
            deploymentId: "d2",
            status: "DEPLOYED",
            createdAt: minutesAgo(60),
            gitCommit: "1234567aaa",
            buildSeconds: 80,
        },
        { deploymentId: "d1", status: "ERROR", createdAt: minutesAgo(120), gitCommit: "7654321bbb" },
    ]);
});
afterEach(() => {
    mocks.activities = [];
    mocks.appStatus.clear();
    cleanup();
    vi.clearAllMocks();
});

describe("Deployments timeline", () => {
    it("tells otherwise identical deploys apart by what started them, and says who cancelled one", async () => {
        const image = createTestApp({ sourceType: "CONTAINER", containerImageSource: "n8nio/n8n:2.42.7" });
        const row = { image: "n8nio/n8n:2.42.7", imageDigest: "sha256:906dd7fb0a2f00", createdAt: minutesAgo(5) };
        mocks.history.mockResolvedValue([
            {
                ...row,
                deploymentId: "d3",
                status: "CANCELLED",
                trigger: "redeploy",
                triggeredBy: "Ana",
                cancelledBy: "Alex",
            },
            { ...row, deploymentId: "d2", status: "DEPLOYED", trigger: "redeploy", triggeredBy: "Alex" },
            { ...row, deploymentId: "d1", status: "SHUTDOWN", trigger: "rollback", triggeredBy: "Alex" },
            { ...row, deploymentId: "d0", status: "SHUTDOWN", trigger: "deploy-hook" },
            { ...row, deploymentId: "d-1", status: "SHUTDOWN", trigger: "cancel", triggeredBy: "Ana" },
        ]);
        renderTab({ app: { ...image, gitBranch: null } });

        // How it started beside who started it, whose avatar names them; the trigger's hint says both.
        const redeploy = await screen.findByTitle("Redeploy by Alex");
        expect(redeploy.textContent).toBe("Redeploy");
        expect(redeploy.previousElementSibling?.querySelector(".avatar")).toBeTruthy();
        expect(redeploy.previousElementSibling?.querySelector(".sr-only")?.textContent).toBe("by Alex");
        expect(screen.getByTitle("Rollback by Alex").textContent).toBe("Rollback");
        expect(screen.getByTitle("Deploy hook").previousElementSibling?.textContent).toBe("");
        expect(screen.getByTitle("Rollback after cancel by Ana").textContent).toBe("Rollback after cancel");
        expect(screen.getByText("Cancelled by Alex")).toBeTruthy();
        expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
        // An ended Deployment has nothing to cancel.
        expect(screen.queryByRole("button", { name: "Cancel deployment" })).toBeNull();
    });

    it("links the settings of a fastploy.yaml App's Deployment to its service's block in the file", async () => {
        mocks.history.mockResolvedValue([{ deploymentId: "d2", status: "DEPLOYED", createdAt: minutesAgo(5) }]);
        const url = `https://github.com/acme/shop/blob/${"a".repeat(40)}/fastploy.yaml#L12`;
        mocks.fileSource.mockResolvedValue({
            service: "web",
            path: "fastploy.yaml",
            commit: "a".repeat(40),
            url,
            keys: ["port", "replicas"],
        });
        renderTab();
        fireEvent.click(await screen.findByRole("button", { name: /^Deploy .*Deployed/ }));

        const link = await screen.findByRole("link", { name: "fastploy.yaml at aaaaaaa" });
        expect(link.getAttribute("href")).toBe(url);
        expect(link.closest("p")?.textContent).toBe("Settings of web from fastploy.yaml at aaaaaaa: port, replicas");
        expect(mocks.fileSource).toHaveBeenCalledWith(gitApp.id, "d2");
    });

    it("leaves cancelling a rollout to the App's header, and shows its clock once", async () => {
        mocks.history.mockResolvedValue([
            { deploymentId: "d5", status: "DEPLOYING", createdAt: minutesAgo(1), gitCommit: "abcdef1234" },
        ]);
        renderTab();
        expect(await screen.findByText("build log d5")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Cancel deployment" })).toBeNull();
        // Open, its step carries the clock; the row does not repeat it.
        expect(screen.getAllByText(/^\d+:\d{2}$/)).toHaveLength(1);
        fireEvent.click(screen.getByRole("button", { name: /abcdef1/ }));
        expect(screen.getAllByText(/^\d+:\d{2}$/)).toHaveLength(1);
    });

    it("says on the Deploy step why a deploy whose Replicas are all ready still deploys, as the Overview does", async () => {
        const note = "Every Replica is ready. Fastploy checks they stay up before the deploy is done.";
        mocks.history.mockResolvedValue([
            { deploymentId: "d5", status: "DEPLOYING", createdAt: minutesAgo(1), gitCommit: "abcdef1234" },
            { deploymentId: "d4", status: "SHUTDOWN", createdAt: minutesAgo(9), gitCommit: "1234567aaa" },
        ]);
        mocks.appStatus.set(gitApp.id, { deploymentId: "d5", deploymentStatus: "DEPLOYING", confirming: true });
        renderTab();
        expect(await screen.findByText("build log d5")).toBeTruthy();
        expect(screen.getByText(note)).toBeTruthy();
        // Another Deployment's steps never borrow the live rollout's note.
        fireEvent.click(screen.getByRole("button", { name: /1234567/ }));
        expect(screen.getByText("build log d4")).toBeTruthy();
        expect(screen.queryByText(note)).toBeNull();
    });

    it("lists a first deploy as soon as its row exists, before the App's live room says so", async () => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        mocks.history.mockResolvedValue([]);
        const view = renderTab();
        await act(() => vi.advanceTimersByTimeAsync(0));
        expect(screen.getByText("No deployments yet")).toBeTruthy();

        mocks.activities = [{ appId: gitApp.id, deploymentId: "d9" }];
        view.rerender(
            <CanvasPanelContext.Provider value={null}>
                <TooltipProvider>
                    <BuildsTab app={gitApp} role={RolePermissionEnum.READWRITE} />
                </TooltipProvider>
            </CanvasPanelContext.Provider>,
        );
        // The server may not have written the row yet; it asks again every 1.5 s until the history lists it.
        mocks.history.mockResolvedValue([
            { deploymentId: "d9", status: "BUILDING", createdAt: minutesAgo(0), gitCommit: "abcdef1234" },
        ]);
        const reads = historyReads();
        await act(() => vi.advanceTimersByTimeAsync(1_499));
        expect(historyReads()).toBe(reads);
        await act(() => vi.advanceTimersByTimeAsync(1));
        expect(historyReads()).toBe(reads + 1);
        await act(() => vi.waitFor(() => screen.getByText("build log d9")));
        expect(screen.getByText("build log d9")).toBeTruthy();
    });

    it("rereads the history when the live deploy's status changes, not when its Replicas do", async () => {
        const live = (deploymentStatus: string, readyReplicas: number) =>
            mocks.appStatus.set(gitApp.id, { deploymentId: "d3", deploymentStatus, readyReplicas });
        const rerender = (view: ReturnType<typeof renderTab>) =>
            view.rerender(
                <CanvasPanelContext.Provider value={null}>
                    <TooltipProvider>
                        <BuildsTab app={gitApp} role={RolePermissionEnum.READWRITE} />
                    </TooltipProvider>
                </CanvasPanelContext.Provider>,
            );
        live("BUILDING", 0);
        const view = renderTab();
        expect(await screen.findByText("build log d3")).toBeTruthy();
        const calls = historyReads();
        live("BUILDING", 1);
        rerender(view);
        expect(historyReads()).toBe(calls);
        live("DEPLOYING", 1);
        rerender(view);
        await waitFor(() => expect(historyReads()).toBe(calls + 1));
    });

    it("opens the deploy in progress with its steps and live log, and keeps one deploy open at a time", async () => {
        renderTab();
        expect(await screen.findByText("build log d3")).toBeTruthy();
        const steps = screen.getByRole("list", { name: "Deploy steps" });
        expect(within(steps).getByText(/Queued/).textContent).toContain("done");
        expect(within(steps).getByText(/Build/).textContent).toContain("current");
        expect(screen.getByTitle("Built in 1m 20s").textContent).toBe("1m 20s");
        expect(screen.getByText("Live", { selector: ".sr-only" })).toBeTruthy();
        // The Live badge speaks for the running deploy; no second "Running" beside it.
        expect(screen.queryByText("Running")).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: /7654321/ }));
        expect(screen.queryByText("build log d3")).toBeNull();
        expect(screen.getByText("build log d1")).toBeTruthy();
        // A failed deploy that never finished its Build failed at the Build.
        expect(within(screen.getByRole("list", { name: "Deploy steps" })).getByText(/Build/).textContent).toContain(
            "failed",
        );
        expect(new URL(window.location.href).searchParams.get("logs")).toBe("d1");

        fireEvent.click(screen.getByRole("button", { name: /7654321/ }));
        expect(screen.queryByRole("list", { name: "Deploy steps" })).toBeNull();
        expect(new URL(window.location.href).searchParams.has("logs")).toBe(false);
    });

    it("says why a deploy failed in one line, and all of it with the log once opened", async () => {
        const reason =
            "A Replica stopped with exit code 1 and keeps restarting. Check the App's logs. Run fastploy logs web --deployment for its log.";
        mocks.history.mockResolvedValue([
            {
                deploymentId: "d2",
                status: "ERROR",
                createdAt: minutesAgo(5),
                gitCommit: "abcdef1234",
                errorMessage: reason,
            },
            { deploymentId: "d1", status: "DEPLOYED", createdAt: minutesAgo(60), gitCommit: "1234567aaa" },
        ]);
        renderTab();

        const line = await screen.findByText(reason);
        expect(line.className).toContain("why");
        expect(line.getAttribute("title")).toBe(reason);
        // The previous deploy still serves while the failed one never became ready.
        expect(screen.getByText("Live", { selector: ".sr-only" })).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: /abcdef1/ }));
        expect(screen.getAllByText(reason).map((node) => node.tagName)).toEqual(["SPAN", "P"]);
        expect(screen.getByText("build log d2")).toBeTruthy();
    });

    it("folds what the Server said under Technical details, after the plain reason", async () => {
        const plain = "Fastploy couldn't pull the image. Check the image name and its registry's credentials.";
        const raw = "pull access denied for ghcr.io/acme/web, repository does not exist or may require authorization";
        mocks.history.mockResolvedValue([
            {
                deploymentId: "d2",
                status: "ERROR",
                createdAt: minutesAgo(5),
                gitCommit: "abcdef1234",
                errorMessage: `${plain}\n${raw}`,
            },
        ]);
        renderTab();

        const line = await screen.findByText(plain);
        expect(line.getAttribute("title")).toBe(plain);
        expect(screen.queryByText(raw)).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: /abcdef1/ }));
        expect(screen.getByText("Technical details")).toBeTruthy();
        expect(screen.getByText(raw).closest("details")).toBeTruthy();
    });

    it("shows the live deploy's build log only; runtime logs live in Overview", async () => {
        mocks.history.mockResolvedValue([
            { deploymentId: "d2", status: "DEPLOYED", createdAt: minutesAgo(60), gitCommit: "1234567aaa" },
        ]);
        renderTab();
        fireEvent.click(await screen.findByRole("button", { name: /1234567/ }));
        expect(screen.getByText("build log d2")).toBeTruthy();
        expect(screen.getByText("Build and deploy log")).toBeTruthy();
        expect(screen.queryByRole("tab", { name: "Runtime logs" })).toBeNull();
        expect(screen.queryByText("runtime log")).toBeNull();
    });

    it("words each deploy as an event and names an image deploy's log a deploy log", async () => {
        mocks.history.mockResolvedValue([
            { deploymentId: "d3", status: "DEPLOYED", createdAt: minutesAgo(5), buildMethod: "DOCKERFILE" },
            { deploymentId: "d2", status: "SHUTDOWN", createdAt: minutesAgo(60) },
            { deploymentId: "d1", status: "ERROR", createdAt: minutesAgo(90) },
        ]);
        renderTab({ app: createTestApp({ sourceType: "CONTAINER", containerImageSource: "nginx:1" }) });
        expect(await screen.findByText("Replaced", { selector: ".sr-only" })).toBeTruthy();
        expect(screen.getByText("Failed", { selector: ".sr-only" })).toBeTruthy();
        // Named as a build, so it does not read as what started the deploy; an open deploy says how it was built.
        fireEvent.click(screen.getAllByRole("button", { name: /nginx:1/ })[0]);
        expect(screen.getByText("Dockerfile build")).toBeTruthy();
        fireEvent.click(screen.getAllByRole("button", { name: /nginx:1/ })[1]);
        expect(screen.getByText("Deploy log")).toBeTruthy();
    });

    it("warns about a Build that runs unusually long and opens its log", async () => {
        mocks.activities = [{ appId: gitApp.id, deploymentId: "d4" }];
        mocks.history.mockResolvedValue([
            { deploymentId: "d4", status: "BUILDING", createdAt: minutesAgo(20), buildJobName: "build-4" },
            { deploymentId: "d3", status: "SHUTDOWN", createdAt: minutesAgo(60) },
        ]);
        renderTab();
        const alert = await screen.findByRole("alert");
        expect(alert.textContent).toContain("This Build has been running for");
        expect(within(alert).queryByRole("button", { name: "Open log" })).toBeNull();
        fireEvent.click(screen.getByRole("button", { expanded: true }));
        fireEvent.click(await within(alert).findByRole("button", { name: "Open log" }));
        expect(screen.getByText("build log d4")).toBeTruthy();
        // Cancelling is the App header's, as for every deploy.
        expect(alert.textContent).toContain("cancel the deployment and deploy again");
        expect(within(alert).queryByRole("button", { name: "Cancel deployment" })).toBeNull();
        mocks.activities = [];
    });

    it("keeps Build and rollback actions from readers", async () => {
        mocks.history.mockResolvedValue([
            { deploymentId: "d4", status: "BUILDING", createdAt: minutesAgo(20), buildJobName: "build-4" },
            { deploymentId: "d3", status: "SHUTDOWN", createdAt: minutesAgo(60), gitCommit: "abcdef1234" },
        ]);
        renderTab({ role: RolePermissionEnum.READ });
        expect(await screen.findByText("build log d4")).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.queryByRole("button", { name: /Cancel deployment/ })).toBeNull();
        openMenu(screen.getAllByRole("listitem")[screen.getAllByRole("listitem").length - 1]);
        expect(screen.queryByRole("menuitem", { name: /Roll back/ })).toBeNull();
        expect(screen.queryByRole("button", { name: /Roll back/ })).toBeNull();
    });

    it("rolls back to an earlier commit, named with its Deployment, and opens the new deploy", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        mocks.rollBack.mockResolvedValue({ deploymentId: "d9", message: "Rolling back." });
        mocks.history.mockResolvedValue([
            { deploymentId: "d4", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "9999999aaa" },
            {
                deploymentId: "d3",
                status: "SHUTDOWN",
                createdAt: minutesAgo(60),
                gitCommit: "abcdef1234",
                gitCommitMessage: "Add search",
            },
        ]);
        renderTab();
        const row = (await screen.findByRole("button", { name: /abcdef1/ })).closest("li") as HTMLElement;
        openMenu(row);
        fireEvent.click(screen.getByRole("menuitem", { name: /Roll back to this Deployment/ }));
        await waitFor(() =>
            expect(mocks.confirm).toHaveBeenCalledWith(
                expect.objectContaining({
                    title: "Roll back to abcdef1?",
                    description: expect.stringMatching(
                        /^It deploys the Deployment of .+ again: commit abcdef1 \(Add search\)/,
                    ),
                }),
            ),
        );
        expect(mocks.rollBack).not.toHaveBeenCalled();

        openMenu(row);
        fireEvent.click(screen.getByRole("menuitem", { name: /Roll back to this Deployment/ }));
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({
                    href: "/demo-project/demo-environment/demo-app/deployments?logs=d9",
                    resetScroll: false,
                }),
            ),
        );
        expect(mocks.rollBack).toHaveBeenCalledWith("demo-app", "d3");
    });

    it("offers Roll back in an open Deployment, and says why the current one and one that never ran can't", async () => {
        mocks.confirm.mockResolvedValue(false);
        mocks.history.mockResolvedValue([
            { deploymentId: "d4", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "9999999aaa" },
            { deploymentId: "d3", status: "SHUTDOWN", createdAt: minutesAgo(60), gitCommit: "abcdef1234" },
            { deploymentId: "d2", status: "ERROR", createdAt: minutesAgo(90), gitCommit: "7654321bbb" },
        ]);
        renderTab();

        const current = (await screen.findByRole("button", { name: /9999999/ })).closest("li") as HTMLElement;
        fireEvent.click(within(current).getByRole("button", { name: /9999999/ }));
        const blocked = within(current).getByRole("button", { name: "Roll back to this Deployment" });
        expect(blocked.hasAttribute("disabled")).toBe(true);
        expect(within(current).getByText("This is the App's current Deployment.")).toBeTruthy();

        const failed = screen.getByRole("button", { name: /7654321/ }).closest("li") as HTMLElement;
        openMenu(failed);
        const item = screen.getByRole("menuitem", { name: /Roll back to this Deployment/ });
        expect(item.getAttribute("aria-disabled")).toBe("true");
        expect(item.textContent).toContain("It never ran, so it has no image to go back to.");
        fireEvent.keyDown(item, { key: "Escape" });

        const earlier = screen.getByRole("button", { name: /abcdef1/ }).closest("li") as HTMLElement;
        fireEvent.click(within(earlier).getByRole("button", { name: /abcdef1/ }));
        fireEvent.click(within(earlier).getByRole("button", { name: "Roll back to this Deployment" }));
        await waitFor(() =>
            expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Roll back to abcdef1?" })),
        );
    });

    it("names each deploy of an image App by the image it ran, and rolls back to an earlier tag", async () => {
        mocks.confirm.mockResolvedValue(true);
        mocks.rollBack.mockResolvedValue({ deploymentId: "d9", message: "Rolling back." });
        mocks.history.mockResolvedValue([
            {
                deploymentId: "d4",
                status: "DEPLOYED",
                createdAt: minutesAgo(5),
                image: "ghcr.io/acme/web:v2",
                imageDigest: `sha256:${"3f2a".repeat(16)}`,
                // The commit of the Stack that deployed it, which says nothing about the image.
                gitCommit: "e4bb774aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                gitCommitMessage: "Bump api",
            },
            { deploymentId: "d3", status: "SHUTDOWN", createdAt: minutesAgo(60), image: "ghcr.io/acme/web:v1" },
        ]);
        renderTab({ app: createTestApp({ sourceType: "CONTAINER", containerImageSource: "ghcr.io/acme/web:v2" }) });
        const earlier = (await screen.findByRole("button", { name: /Deploy web:v1/ })).closest("li");
        expect(screen.getByRole("button", { name: /Deploy web:v2/ })).toBeTruthy();
        // Short like the App's header; the whole reference is a hover away.
        expect(screen.getByText("web:v1").getAttribute("title")).toBe("ghcr.io/acme/web:v1");
        expect(screen.getByText("3f2a3f2a3f2a")).toBeTruthy();
        expect(screen.queryByText("e4bb774")).toBeNull();
        expect(screen.queryByText("Bump api")).toBeNull();

        openMenu(earlier as HTMLElement);
        fireEvent.click(screen.getByRole("menuitem", { name: /Roll back to this Deployment/ }));

        await waitFor(() => expect(mocks.rollBack).toHaveBeenCalledWith("demo-app", "d3"));
        expect(mocks.confirm).toHaveBeenCalledWith(
            expect.objectContaining({
                title: "Roll back to ghcr.io/acme/web:v1?",
                description: expect.stringMatching(
                    /^It deploys the Deployment of .+ again: this image with the settings and variables it ran with\.$/,
                ),
            }),
        );
    });

    it("says a rollback replaces the Deployment in progress, which can't itself be rolled back to", async () => {
        mocks.confirm.mockResolvedValue(false);
        mocks.history.mockResolvedValue([
            { deploymentId: "d5", status: "BUILDING", createdAt: minutesAgo(1), gitCommit: "5555555ccc" },
            { deploymentId: "d4", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "9999999aaa" },
        ]);
        renderTab();
        openMenu((await screen.findByRole("button", { name: /5555555/ })).closest("li") as HTMLElement);
        const building = screen.getByRole("menuitem", { name: /Roll back to this Deployment/ });
        expect(building.getAttribute("aria-disabled")).toBe("true");
        expect(building.textContent).toContain("It is still deploying, so it has no image to go back to yet.");
        fireEvent.keyDown(building, { key: "Escape" });

        openMenu(screen.getByRole("button", { name: /9999999/ }).closest("li") as HTMLElement);
        fireEvent.click(screen.getByRole("menuitem", { name: /Roll back to this Deployment/ }));
        await waitFor(() =>
            expect(mocks.confirm).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: expect.stringContaining("It replaces the Deployment in progress, which stops."),
                }),
            ),
        );
    });

    it("keeps the App's current Deployment current while a linked deploy is not listed yet", async () => {
        mocks.search.value = "logs=d9";
        mocks.history.mockResolvedValue([
            { deploymentId: "d4", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "9999999aaa" },
            { deploymentId: "d3", status: "SHUTDOWN", createdAt: minutesAgo(60), gitCommit: "abcdef1234" },
        ]);
        renderTab();
        openMenu((await screen.findByRole("button", { name: /9999999/ })).closest("li") as HTMLElement);
        const current = screen.getByRole("menuitem", { name: /Roll back to this Deployment/ });
        expect(current.getAttribute("aria-disabled")).toBe("true");
        expect(current.textContent).toContain("This is the App's current Deployment.");
    });

    it("names the Zeeli Vault version a deploy delivered, and rolls back to it", async () => {
        mocks.confirm.mockResolvedValue(false);
        const vault = { version: 7, projectName: "shop", environmentName: "production" };
        mocks.history.mockResolvedValue([
            { deploymentId: "d4", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "9999999aaa" },
            { deploymentId: "d3", status: "SHUTDOWN", createdAt: minutesAgo(60), gitCommit: "abcdef1234", vault },
        ]);
        mocks.search.value = "logs=d3";
        renderTab();
        expect(await screen.findByText("Zeeli Vault version 7 (shop / production)")).toBeTruthy();
        openMenu(screen.getByRole("button", { name: /abcdef1/ }).closest("li") as HTMLElement);
        fireEvent.click(screen.getByRole("menuitem", { name: /Roll back to this Deployment/ }));
        await waitFor(() =>
            expect(mocks.confirm).toHaveBeenCalledWith(
                expect.objectContaining({
                    description: expect.stringContaining("and Zeeli Vault version 7"),
                }),
            ),
        );
    });

    it("stays put when a rollback fails", async () => {
        mocks.confirm.mockResolvedValue(true);
        mocks.rollBack.mockResolvedValue(new ApiProblem(409, { detail: "That Deployment is no longer available." }));
        mocks.history.mockResolvedValue([
            { deploymentId: "d4", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "9999999aaa" },
            { deploymentId: "d3", status: "SHUTDOWN", createdAt: minutesAgo(60), gitCommit: "abcdef1234" },
        ]);
        renderTab();
        openMenu((await screen.findByRole("button", { name: /abcdef1/ })).closest("li") as HTMLElement);
        fireEvent.click(screen.getByRole("menuitem", { name: /Roll back to this Deployment/ }));
        await waitFor(() => expect(mocks.rollBack).toHaveBeenCalled());
        expect(routing.navigate).not.toHaveBeenCalled();
    });

    it("copies deployment IDs from a row's menu, which leaves cancelling to the App's header", async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
        mocks.history.mockResolvedValue([
            {
                deploymentId: "d3",
                status: "BUILDING",
                createdAt: minutesAgo(1),
                gitCommit: "abcdef1234",
                buildJobName: "build-3",
            },
        ]);
        renderTab();
        const row = (await screen.findByRole("button", { name: /abcdef1/ })).closest("li") as HTMLElement;
        openMenu(row);
        fireEvent.click(screen.getByRole("menuitem", { name: /Copy deployment ID/ }));
        await waitFor(() => expect(writeText).toHaveBeenCalledWith("d3"));
        openMenu(row);
        expect(screen.queryByRole("menuitem", { name: /Cancel deployment/ })).toBeNull();
    });

    it("shows a linked deploy before the history lists it", async () => {
        mocks.search.value = "logs=d9";
        renderTab();
        expect(await screen.findByText("build log d9")).toBeTruthy();
        expect(screen.queryByText("build log d3")).toBeNull();
    });

    it("retries a failed history and explains an empty one", async () => {
        mocks.history.mockResolvedValueOnce(new ApiProblem(400, { detail: "Compute unreachable" }));
        renderTab();
        expect(screen.getByRole("status", { name: "Loading deployments" })).toBeTruthy();
        expect(await screen.findByText("Compute unreachable")).toBeTruthy();
        mocks.history.mockResolvedValueOnce(new ApiProblem(502, { title: "Bad Gateway" }));
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(await screen.findByText("Something failed on our side. Try again.")).toBeTruthy();
        mocks.history.mockResolvedValueOnce([]);
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(await screen.findByText("No deployments yet")).toBeTruthy();
    });

    it("shows 25 deploys, then more on request", async () => {
        mocks.history.mockResolvedValue(
            Array.from({ length: 27 }, (_, index) => ({
                deploymentId: `d${index}`,
                status: "SHUTDOWN",
                createdAt: minutesAgo(index + 1),
                gitCommit: `${index}`.padStart(7, "0"),
            })),
        );
        renderTab();
        expect(await screen.findByText("Showing 25 of 27")).toBeTruthy();
        expect(screen.getAllByRole("button", { name: /^Deployment options/ })).toHaveLength(25);
        fireEvent.click(screen.getByRole("button", { name: "Load more" }));
        expect(screen.getAllByRole("button", { name: /^Deployment options/ })).toHaveLength(27);
        expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    });

    it("groups the Deployments by day, and shows only the failed ones on request", async () => {
        // Noon in UTC, the time zone dates show in by default, so a day and two hours ago is yesterday.
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
        onTestFinished(() => {
            vi.useRealTimers();
        });
        mocks.history.mockResolvedValue([
            { deploymentId: "d3", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "abcdef1234" },
            { deploymentId: "d2", status: "ERROR", createdAt: minutesAgo(26 * 60), gitCommit: "7654321bbb" },
            { deploymentId: "d1", status: "SHUTDOWN", createdAt: minutesAgo(27 * 60), gitCommit: "1234567aaa" },
        ]);
        renderTab();
        expect(await screen.findByRole("list", { name: "Deployments of Today" })).toBeTruthy();
        const yesterday = screen.getByRole("list", { name: "Deployments of Yesterday" });
        expect(within(yesterday).getAllByRole("listitem")).toHaveLength(2);
        // Today's reads as an age, an earlier day's as its time under the day's label.
        expect(within(yesterday).getAllByText(/^\d{2}:\d{2}$/)).toHaveLength(2);

        fireEvent.click(screen.getByRole("radio", { name: "Failed" }));
        expect(screen.queryByRole("list", { name: "Deployments of Today" })).toBeNull();
        expect(screen.getAllByRole("listitem")).toHaveLength(1);
        expect(screen.getByRole("button", { name: /7654321/ })).toBeTruthy();
        cleanup();

        mocks.history.mockResolvedValue([
            { deploymentId: "d3", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "abcdef1234" },
        ]);
        renderTab();
        fireEvent.click(await screen.findByRole("radio", { name: "Failed" }));
        expect(screen.getByText("No failed Deployments.")).toBeTruthy();
    });

    it("redeploys from the latest Deployment's row and rolls back from an earlier one's", async () => {
        mocks.confirm.mockResolvedValue(false);
        mocks.history.mockResolvedValue([
            { deploymentId: "d4", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "9999999aaa" },
            { deploymentId: "d3", status: "SHUTDOWN", createdAt: minutesAgo(60), gitCommit: "abcdef1234" },
            { deploymentId: "d2", status: "ERROR", createdAt: minutesAgo(90), gitCommit: "7654321bbb" },
        ]);
        renderTab();
        const row = async (sha: string) =>
            (await screen.findByRole("button", { name: new RegExp(sha) })).closest("li") as HTMLElement;
        // The latest row's deploy is the header's, named for what it deploys.
        fireEvent.click(within(await row("9999999")).getByRole("button", { name: "Deploy changes" }));
        expect(mocks.deploy).toHaveBeenCalledOnce();

        const earlier = await row("abcdef1");
        expect(within(earlier).queryByRole("button", { name: "Deploy changes" })).toBeNull();
        fireEvent.click(within(earlier).getByRole("button", { name: "Roll back" }));
        await waitFor(() =>
            expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Roll back to abcdef1?" })),
        );
        // One that never ran has nothing to roll back to, so its row offers only its log.
        const failed = await row("7654321");
        expect(within(failed).queryByRole("button", { name: "Roll back" })).toBeNull();
        fireEvent.click(within(failed).getByRole("button", { name: "Logs" }));
        expect(screen.getByText("build log d2")).toBeTruthy();
        expect(within(failed).getByRole("button", { name: "Hide log" })).toBeTruthy();
    });

    it("opens a Deployment's own page from its row and its menu, while its log still opens in place", async () => {
        mocks.history.mockResolvedValue([
            { deploymentId: "d4", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "9999999aaa" },
        ]);
        renderTab();
        const row = (await screen.findByRole("button", { name: /9999999/ })).closest("li") as HTMLElement;
        expect(within(row).getByRole("link", { name: "Open" }).getAttribute("href")).toBe("/deployments/d4");
        openMenu(row);
        expect(screen.getByRole("menuitem", { name: /Open Deployment/ }).getAttribute("href")).toBe("/deployments/d4");
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
        fireEvent.click(within(row).getByRole("button", { name: "Logs" }));
        expect(screen.getByText("build log d4")).toBeTruthy();
    });

    it("names the readers' rows' log only, with no deploy action", async () => {
        mocks.history.mockResolvedValue([
            { deploymentId: "d4", status: "DEPLOYED", createdAt: minutesAgo(5), gitCommit: "9999999aaa" },
        ]);
        renderTab({ role: RolePermissionEnum.READ });
        const current = (await screen.findByRole("button", { name: /9999999/ })).closest("li") as HTMLElement;
        expect(within(current).getByRole("button", { name: "Logs" })).toBeTruthy();
        expect(within(current).queryByRole("button", { name: "Redeploy" })).toBeNull();
    });

    it("leaves widening the canvas panel to its head, and narrows it when leaving", async () => {
        const setExpanded = vi.fn();
        const view = renderTab({}, { expanded: true, setExpanded });
        expect(await screen.findByRole("region", { name: "Deployments" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Widen panel|Narrow panel/ })).toBeNull();
        view.unmount();
        expect(setExpanded).toHaveBeenLastCalledWith(false);
    });
});
