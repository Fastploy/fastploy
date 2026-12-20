import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { stubEventSource } from "@/__tests__/fake-event-source";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { Contract } from "@/shared/api/contract";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import AppStatusIndicator from "@/web/components/custom/app-status-indicator";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { appLiveStatusService } from "@/web/lib/services/app-live-status.service";
import { useAppStatus, useConfirmDialog, useDeploymentActivity, useInputDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { entryState } from "../../$projectId/project-deploy-bar.utils";
import AppActionButtons, { AppContextMenu, AppDangerZone, useAppDeploy } from "./app-action-buttons";

const access = vi.hoisted(() => ({ write: true, remove: false }));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: vi.fn((run: () => Promise<unknown>) => run().catch(() => undefined)) },
}));
vi.mock("@/web/lib/permissions/use-permissions", () => ({
    usePermissions: () => ({ permissions: { canWriteApp: () => access.write, canDeleteApp: () => access.remove } }),
}));
vi.mock("./app-events-dialog", () => ({ AppEventsDialog: () => null }));
vi.mock("./overview/shell-dialog", () => ({
    ShellDialog: ({ children }: { children: React.ReactNode }) => children,
}));

let api = createTestApi();
let routing = createTestRouter();
function Providers({ children }: { children: React.ReactNode }) {
    return (
        <routing.wrapper>
            <api.wrapper>{children}</api.wrapper>
        </routing.wrapper>
    );
}
const callsTo = (contract: Contract) => api.calls.filter((call) => call.contract === contract);
const offline = () => new ApiProblem(503, { detail: "Compute is offline." });

const app = createTestApp({ containerImageSource: "nginx:stable" });
const status = {
    appId: app.id,
    appName: app.name,
    projectId: app.projectId,
    projectName: app.project.name,
    environmentId: "env-1",
    deploymentStatus: "SHUTDOWN" as const,
    hasDeployment: false,
};

const renderButtons = (ui: React.ReactElement) =>
    render(<TooltipProvider>{ui}</TooltipProvider>, { wrapper: Providers });

function openActionsMenu() {
    const trigger = screen.getByRole("button", { name: "App actions" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
}

/** A place other than the header that offers the App's deploy, as the Deployments tab's rows do. */
function RowDeploy({ target }: { target: typeof app }) {
    const deploy = useAppDeploy(target);
    return deploy ? (
        <button type="button" onClick={deploy.run}>
            {deploy.label}
        </button>
    ) : null;
}

describe("App lifecycle controls", () => {
    beforeEach(() => {
        api = createTestApi();
        for (const contract of [
            appContracts.deployApp,
            appContracts.startApp,
            appContracts.stopApp,
            appContracts.restartApp,
            appContracts.cancelAppDeployment,
            appContracts.deleteApp,
        ])
            api.answer(contract, contract === appContracts.deployApp ? { deploymentId: "d-new" } : undefined);
        api.answer(appContracts.getDeployState, { changes: [] });
        vi.mocked(Toast.fromMutation).mockClear();
        routing = createTestRouter();
        access.write = true;
        access.remove = false;
        useAppStatus.getState().setAppStatus([status]);
        useDeploymentActivity.setState({ activities: [] });
    });
    afterEach(() => {
        cleanup();
        appLiveStatusService.stop();
        vi.unstubAllGlobals();
    });
    it("updates the shared status, header, deploy controls and project progress from the same live stream", async () => {
        const sources = stubEventSource();
        renderButtons(
            <>
                <AppStatusIndicator appId={app.id} showLabel />
                <AppActionButtons app={app} />
            </>,
        );
        appLiveStatusService.start();
        const entry = { appId: app.id, name: app.name, deploymentId: "release" };
        const run = { startedAt: Date.now(), entries: [entry] };
        for (const [deploymentStatus, label, expectedProgress] of [
            ["PENDING", "Queued", "active"],
            ["BUILDING", "Building", "active"],
            ["ERROR", "Failed", "failed"],
        ] as const) {
            await act(async () => {
                sources[0].emit({ ...status, deploymentId: "release", deploymentStatus });
            });
            expect(await screen.findByText(label)).toBeTruthy();
            const current = useAppStatus.getState().appStatus.get(app.id);
            expect(current?.deploymentStatus).toBe(deploymentStatus);
            expect(useDeploymentActivity.getState().activities[0].status).toBe(deploymentStatus);
            expect(entryState(entry, run, current)).toBe(expectedProgress);
        }
        expect(screen.queryByRole("button", { name: "Deploying…" })).toBeNull();
        expect(screen.getByRole("button", { name: "Deploy" }).hasAttribute("disabled")).toBe(false);
    });
    it.each(["primary", "secondary"] as const)(
        "uses consistent deploy controls for an undeployed App (%s)",
        (emphasis) => {
            renderButtons(<AppActionButtons app={app} emphasis={emphasis} />);
            openActionsMenu();
            expect(screen.queryByRole("menuitem", { name: "Start App" })).toBeNull();
            expect(screen.queryByRole("menuitem", { name: "Stop App" })).toBeNull();
            expect(screen.getByRole("button", { name: "Deploy" }).hasAttribute("disabled")).toBe(false);
        },
    );
    it("offers a shell to writers of a running App only", () => {
        const shell = () => screen.queryByRole("button", { name: "Open shell" });
        renderButtons(<AppActionButtons app={app} />);
        expect(shell()).toBeNull();
        cleanup();
        useAppStatus.getState().setAppStatus([{ ...status, deploymentStatus: "DEPLOYED", hasDeployment: true }]);
        renderButtons(<AppActionButtons app={app} />);
        expect(shell()).toBeTruthy();
        cleanup();
        renderButtons(<AppActionButtons app={{ ...app, desiredState: "STOPPED" }} />);
        expect(shell()).toBeNull();
        cleanup();
        access.write = false;
        renderButtons(<AppActionButtons app={app} />);
        expect(shell()).toBeNull();
    });
    it("restores state and reports failed activity when deployment admission fails", async () => {
        api.answer(appContracts.deployApp, offline());
        renderButtons(<AppActionButtons app={app} />);
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Deploy" })));
        expect(useAppStatus.getState().appStatus.get(app.id)).toMatchObject(status);
        expect(useDeploymentActivity.getState().activities[0].status).toBe("ERROR");
        expect(screen.getByRole("button", { name: "Deploy" }).hasAttribute("disabled")).toBe(false);
    });
    it("says a deploy keeps a stopped App stopped, and deploys only once that is confirmed", async () => {
        useAppStatus.getState().setAppStatus([{ ...status, hasDeployment: true }]);
        renderButtons(<AppActionButtons app={{ ...app, desiredState: "STOPPED" }} />);
        // Running the same again shows a refresh, not the rocket of a deploy that brings something new.
        expect(screen.getByRole("button", { name: "Redeploy" }).querySelector("svg")?.getAttribute("class")).toContain(
            "tabler-icon-refresh",
        );
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Redeploy" })));
        expect(useConfirmDialog.getState().data).toMatchObject({
            title: `${app.name} is stopped`,
            okButton: "Deploy and keep stopped",
        });
        await act(async () => useConfirmDialog.getState().closeDialog(false));
        expect(callsTo(appContracts.deployApp)).toHaveLength(0);
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Redeploy" })));
        await act(async () => useConfirmDialog.getState().closeDialog(true));
        expect(callsTo(appContracts.deployApp)).toHaveLength(1);
    });
    it("offers the header's deploy elsewhere with its label and guards, and none while it can't run", async () => {
        useAppStatus.getState().setAppStatus([{ ...status, deploymentStatus: "DEPLOYED", hasDeployment: true }]);
        api.answer(appContracts.getDeployState, { changes: ["Variables"] });
        renderButtons(<RowDeploy target={{ ...app, desiredState: "STOPPED" }} />);
        await act(async () => fireEvent.click(await screen.findByRole("button", { name: "Deploy changes" })));
        expect(useConfirmDialog.getState().data).toMatchObject({ okButton: "Deploy and keep stopped" });
        await act(async () => useConfirmDialog.getState().closeDialog(true));
        expect(callsTo(appContracts.deployApp)).toHaveLength(1);
        cleanup();

        // Nothing to deploy from, or a Deployment already running: no deploy to offer.
        renderButtons(<RowDeploy target={{ ...app, containerImageSource: null }} />);
        expect(screen.queryByRole("button")).toBeNull();
        cleanup();
        useAppStatus.getState().setAppStatus([{ ...status, deploymentStatus: "DEPLOYING", hasDeployment: true }]);
        renderButtons(<RowDeploy target={app} />);
        expect(screen.queryByRole("button")).toBeNull();
    });
    it("treats a stopped App as stopped while its live status still reads otherwise, and keeps Start", async () => {
        useAppStatus.getState().setAppStatus([{ ...status, deploymentStatus: "ERROR", hasDeployment: true }]);
        renderButtons(<AppActionButtons app={{ ...app, desiredState: "STOPPED" }} />);
        openActionsMenu();
        expect(screen.getByRole("menuitem", { name: "Start App" })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: "Stop App" })).toBeNull();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Redeploy" })));
        expect(useConfirmDialog.getState().data).toMatchObject({ okButton: "Deploy and keep stopped" });
        await act(async () => useConfirmDialog.getState().closeDialog(false));
        expect(callsTo(appContracts.deployApp)).toHaveLength(0);
    });
    it("deploys an App that should run without asking, even while its Replicas are down", async () => {
        useAppStatus.getState().setAppStatus([{ ...status, hasDeployment: true }]);
        renderButtons(<AppActionButtons app={app} />);
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Redeploy" })));
        expect(useConfirmDialog.getState().isDialogOpen).toBe(false);
        expect(callsTo(appContracts.deployApp)).toHaveLength(1);
    });
    it("deploys a running App without asking", async () => {
        useAppStatus.getState().setAppStatus([{ ...status, deploymentStatus: "DEPLOYED", hasDeployment: true }]);
        renderButtons(<AppActionButtons app={app} />);
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Redeploy" })));
        expect(useConfirmDialog.getState().isDialogOpen).toBe(false);
        expect(callsTo(appContracts.deployApp)).toHaveLength(1);
    });
    it("offers only Start for an existing stopped deployment", () => {
        useAppStatus.getState().setAppStatus([{ ...status, hasDeployment: true }]);
        renderButtons(<AppActionButtons app={app} />);
        openActionsMenu();
        expect(screen.getByRole("menuitem", { name: "Start App" })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: "Stop App" })).toBeNull();
    });
    it("offers only Stop for a running deployment, with an undo instead of a confirmation", async () => {
        useAppStatus.getState().setAppStatus([{ ...status, deploymentStatus: "DEPLOYED", hasDeployment: true }]);
        renderButtons(<AppActionButtons app={app} />);
        openActionsMenu();
        expect(screen.queryByRole("menuitem", { name: "Start App" })).toBeNull();
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Stop App" })));
        expect(callsTo(appContracts.stopApp)).toHaveLength(1);
        const options = vi.mocked(Toast.fromMutation).mock.lastCall?.[3];
        expect(options?.action?.(undefined)).toMatchObject({ label: "Undo" });
    });
    it("names the deploy button for what it does: deploy changes, the latest commit, or the same image again", async () => {
        useAppStatus.getState().setAppStatus([{ ...status, deploymentStatus: "DEPLOYED", hasDeployment: true }]);
        api.answer(appContracts.getDeployState, { changes: ["Variables"] });
        renderButtons(<AppActionButtons app={app} />);
        expect(await screen.findByRole("button", { name: "Deploy changes" })).toBeTruthy();
        expect(callsTo(appContracts.getDeployState)[0]?.params).toEqual({ appId: app.id });
        cleanup();
        api.answer(appContracts.getDeployState, { changes: [] });

        const git = { ...app, sourceType: "GITHUB", gitBranch: "main", containerImageSource: null };
        renderButtons(<AppActionButtons app={git} />);
        expect(await screen.findByRole("button", { name: "Deploy latest commit" })).toBeTruthy();
        // Rebuild stays behind the chevron.
        expect(screen.getByRole("button", { name: "More deploy options" })).toBeTruthy();
        cleanup();

        // Running the branch's newest commit already, it runs the same again.
        const head = "235be0d".padEnd(40, "0");
        api = createTestApi();
        api.answer(appContracts.getDeployState, { changes: [], runningCommit: head, branchHead: head });
        renderButtons(<AppActionButtons app={git} />);
        expect(await screen.findByRole("button", { name: "Redeploy" })).toBeTruthy();
    });
    it("names the deploy button for what is true the moment a Deployment ends, from what it heard while it ran", async () => {
        const deployed = { ...status, deploymentStatus: "DEPLOYED" as const, hasDeployment: true };
        useAppStatus.getState().setAppStatus([deployed]);
        api.answer(appContracts.getDeployState, { changes: ["Variables"] });
        renderButtons(<AppActionButtons app={app} />);
        expect(await screen.findByRole("button", { name: "Deploy changes" })).toBeTruthy();

        // The Deployment starts: the server no longer counts the changes it deploys, and a live change says so.
        api.answer(appContracts.getDeployState, { changes: [] });
        act(() => useAppStatus.getState().setAppStatus([{ ...deployed, deploymentStatus: "DEPLOYING" }]));
        await act(() => api.queryClient.invalidateQueries({ queryKey: ["app", "apps", app.id] }));
        await vi.waitFor(() => expect(callsTo(appContracts.getDeployState)).toHaveLength(2));

        act(() => useAppStatus.getState().setAppStatus([deployed]));
        expect(screen.getByRole("button", { name: "Redeploy" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Deploy changes" })).toBeNull();
    });
    it("offers Cancel deployment instead of a deploy while one runs, and cancels only once confirmed", async () => {
        const running = { ...status, hasDeployment: true, deploymentStatus: "DEPLOYING" as const, deploymentId: "d-1" };
        useAppStatus.getState().setAppStatus([running]);
        useDeploymentActivity.getState().startActivity({ ...running, status: "DEPLOYING" });
        renderButtons(<AppActionButtons app={app} />);
        expect(screen.queryByRole("button", { name: "Redeploy" })).toBeNull();

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel deployment" })));
        expect(useConfirmDialog.getState().data).toMatchObject({
            title: "Cancel this deployment?",
            description: "Its deployment stops and the previous version runs again.",
            okButton: "Cancel deployment",
        });
        await act(async () => useConfirmDialog.getState().closeDialog(false));
        expect(callsTo(appContracts.cancelAppDeployment)).toHaveLength(0);

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel deployment" })));
        await act(async () => useConfirmDialog.getState().closeDialog(true));
        expect(callsTo(appContracts.cancelAppDeployment).map(({ params }) => params)).toEqual([
            { appId: app.id, deploymentId: "d-1" },
        ]);
        expect(useDeploymentActivity.getState().activities[0].status).toBe("CANCELLED");
    });
    it("offers Cancel deployment on right-click while one runs, and the deploy the header names otherwise", async () => {
        api.answer(
            appContracts.cancelAppDeployment,
            new ApiProblem(409, { detail: "This Deployment already finished." }),
        );
        const props = {
            app,
            position: { x: 0, y: 0 },
            onOpenApp: vi.fn(),
            onClose: vi.fn(),
            onDeleted: vi.fn(),
        };
        useAppStatus
            .getState()
            .setAppStatus([{ ...status, hasDeployment: true, deploymentStatus: "PENDING", deploymentId: "d-2" }]);
        renderButtons(<AppContextMenu {...props} />);
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Cancel deployment" })));
        expect(useConfirmDialog.getState().data).toMatchObject({
            description: "It stops before it deploys. The previous version keeps running.",
        });
        await act(async () => useConfirmDialog.getState().closeDialog(true));
        expect(callsTo(appContracts.cancelAppDeployment)[0]?.params).toEqual({ appId: app.id, deploymentId: "d-2" });
        cleanup();

        useAppStatus.getState().setAppStatus([{ ...status, hasDeployment: true, deploymentStatus: "DEPLOYED" }]);
        renderButtons(<AppContextMenu {...props} />);
        expect(screen.getByRole("menuitem", { name: "Redeploy" })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: "Cancel deployment" })).toBeNull();
    });
    it("hides the rebuild option for container image Apps", () => {
        renderButtons(<AppActionButtons app={app} />);
        expect(screen.queryByRole("button", { name: "More deploy options" })).toBeNull();
    });
    it("offers Delete App only with delete rights, and deletes nothing until confirmed", async () => {
        access.remove = true;
        renderButtons(<AppActionButtons app={app} />);
        openActionsMenu();
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete App" })));
        // Every App asks for its name: one without Volumes may still have a database's data behind its variables.
        expect(useInputDialog.getState().data).toMatchObject({
            title: `Delete ${app.name}?`,
            confirmationValue: app.name,
        });
        await act(async () => useInputDialog.getState().closeDialog(undefined));
        expect(callsTo(appContracts.deleteApp)).toHaveLength(0);
    });
    it("leaves a deleted App, and reads a failed one again so its reason and a retry show", async () => {
        access.remove = true;
        api.answer(appContracts.deleteApp, offline());
        const onDeleted = vi.fn();
        renderButtons(<AppActionButtons app={app} onDeleted={onDeleted} />);
        const invalidate = vi.spyOn(api.queryClient, "invalidateQueries");
        const confirmDelete = async () => {
            openActionsMenu();
            await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete App" })));
            await act(async () => useInputDialog.getState().closeDialog(app.name));
        };

        await confirmDelete();
        expect(callsTo(appContracts.deleteApp)[0]?.params).toEqual({ appId: app.id });
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["app", "apps", app.id] });
        expect(onDeleted).not.toHaveBeenCalled();

        api.answer(appContracts.deleteApp, undefined);
        await confirmDelete();
        expect(onDeleted).toHaveBeenCalled();
        expect(routing.navigate).not.toHaveBeenCalled();
    });
    it("restarts a running App from its menu, and offers no restart before it runs", async () => {
        useAppStatus.getState().setAppStatus([{ ...status, deploymentStatus: "DEPLOYED", hasDeployment: true }]);
        renderButtons(<AppActionButtons app={app} />);
        openActionsMenu();
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Restart App" })));
        expect(callsTo(appContracts.restartApp)[0]?.params).toEqual({ appId: app.id });
        cleanup();
        useAppStatus.getState().setAppStatus([{ ...status, hasDeployment: true }]);
        renderButtons(<AppActionButtons app={app} />);
        openActionsMenu();
        expect(screen.queryByRole("menuitem", { name: "Restart App" })).toBeNull();
    });
    it("explains that an App fastploy.yaml declares is deleted from the file, instead of failing after a confirmation", () => {
        access.remove = true;
        renderButtons(<AppActionButtons app={app} managedBy="Shop" />);
        openActionsMenu();
        const item = screen.getByRole("menuitem", { name: /Delete App/ });
        expect(item.getAttribute("aria-disabled")).toBe("true");
        expect(item.textContent).toContain("Remove it from fastploy.yaml in Shop first.");
    });
    it("hides Delete App without delete rights", () => {
        access.remove = false;
        renderButtons(<AppActionButtons app={app} />);
        openActionsMenu();
        expect(screen.queryByRole("menuitem", { name: "Delete App" })).toBeNull();
    });
    it("asks for the name before deleting an App that holds data", async () => {
        access.remove = true;
        const database = createTestApp({ appType: "POSTGRES", name: "db" });
        render(<AppDangerZone app={database} />, { wrapper: Providers });
        expect(
            screen.getByText(
                "Deletes the database at once with its domains, Volumes, backup schedules and Backups. This can't be undone.",
            ),
        ).toBeTruthy();
        expect(screen.getByText("Delete db")).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete database" })));
        expect(useInputDialog.getState().data).toMatchObject({
            title: "Delete db?",
            okButton: "Delete database",
            confirmationValue: "db",
        });
        await act(async () => useInputDialog.getState().closeDialog("dbx"));
        expect(callsTo(appContracts.deleteApp)).toHaveLength(0);
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete database" })));
        await act(async () => useInputDialog.getState().closeDialog("db"));
        expect(callsTo(appContracts.deleteApp)[0]?.params).toEqual({ appId: database.id });
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ href: `/${database.projectId}/${database.environmentId}` }),
        );
    });
    it("keeps the danger zone's delete off for an App fastploy.yaml declares", () => {
        access.remove = true;
        render(<AppDangerZone app={app} managedBy="Shop" />, { wrapper: Providers });
        expect(screen.getByText("Remove it from fastploy.yaml in Shop first.")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Delete App" }).hasAttribute("disabled")).toBe(true);
    });
});
