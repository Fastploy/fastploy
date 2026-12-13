import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { appContracts } from "@/shared/contracts/app";
import type { AppJobRun, AppJobsView } from "@/shared/model/app-job.model";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import JobsTab from "./jobs-tab";

/** The fake routes answer `{ status, data }` or `{ status: "error", message }`. */
const getAppCronJobs = vi.fn();
const runCronJobNow = vi.fn();
const setCronJobEnabled = vi.fn();
const deleteCronJob = vi.fn();
const cancelRun = vi.fn();
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: {
        fromAction: (action: () => Promise<unknown>) => action(),
        fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined),
    },
}));
vi.mock("./cron-job-edit-dialog", () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock("./run-command-dialog", () => ({
    default: ({ children, onStarted }: { children: ReactNode; onStarted: (name: string) => void }) => (
        <>
            {children}
            <button type="button" onClick={() => onStarted("run-cmd")}>
                Started stub
            </button>
        </>
    ),
}));

const app = createTestApp({ id: "web", environmentId: "env" });
const hour = 60 * 60 * 1000;
const job = (id: string, name: string, enabled = true) => ({
    id,
    appId: "web",
    name,
    schedule: "0 3 * * *",
    command: `node ${id}.js`,
    enabled,
    timeoutMinutes: 30,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    nextRunAt: enabled ? new Date(Date.now() + 5.5 * hour) : undefined,
});
const run = (overrides: Partial<AppJobRun>): AppJobRun => ({
    id: "a0000000-0000-4000-8000-000000000004",
    trigger: "PERSON" as const,
    command: "node cleanup.js",
    status: "SUCCEEDED",
    startedAt: new Date(Date.now() - hour),
    finishedAt: new Date(Date.now() - hour + 65_000),
    ...overrides,
});
const view = (overrides: Partial<AppJobsView> = {}): AppJobsView => ({
    cronJobs: [job("cleanup", "Nightly cleanup"), job("report", "Weekly report", false)],
    runs: [
        run({
            id: "a0000000-0000-4000-8000-000000000003",
            cronJobId: "cleanup",
            trigger: "SCHEDULE" as const,
            status: "RUNNING",
            finishedAt: undefined,
        }),
        run({
            id: "a0000000-0000-4000-8000-000000000002",
            status: "FAILED",
            failure: "the command exited with code 1.",
        }),
    ],
    ...overrides,
});
const confirm = vi.fn();

let api = createTestApi();
beforeEach(() => {
    api = createTestApi();
    api.answer(
        appContracts.getAppCronJobs,
        settingRoute((_body, appId) => getAppCronJobs(appId)),
    );
    api.answer(appContracts.runCronJobNow, ({ params }) => runCronJobNow(params.appId, params.name));
    api.answer(appContracts.setCronJobEnabled, async ({ params, body }) => {
        await setCronJobEnabled(params.appId, { name: params.name, ...(body as object) });
        return { message: "Schedule saved" };
    });
    api.answer(appContracts.deleteCronJob, ({ params }) => deleteCronJob(params.appId, params.name));
    api.answer(appContracts.cancelRun, ({ params }) => cancelRun(params.appId, params.runId));
    api.answer(appContracts.getRunOutput, ({ params }) => ({
        output: `2026-10-20T03:00:05Z output of ${params.runId.endsWith("1") ? "the new run" : "the failed run"}`,
    }));
    useConfirmDialog.setState({ openConfirmDialog: confirm } as never);
    getAppCronJobs.mockResolvedValue({ status: "success", data: view() });
    runCronJobNow.mockResolvedValue({ runId: "a0000000-0000-4000-8000-000000000001" });
    setCronJobEnabled.mockResolvedValue(undefined);
    deleteCronJob.mockResolvedValue(undefined);
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
});

const renderTab = (readonly = false, everDeployed = true) =>
    render(<JobsTab app={app} readonly={readonly} everDeployed={everDeployed} />, { wrapper: api.wrapper });
/** The first list row, of either list, that shows this text. */
const row = async (text: string) =>
    (await screen.findAllByText(text))
        .map((element) => element.closest<HTMLElement>('[role="listitem"]'))
        .find(Boolean) as HTMLElement;

it("lists cron jobs with their schedule in words, next run and last run, and the recent runs", async () => {
    renderTab();

    const cleanupRow = await row("Nightly cleanup");
    expect(within(cleanupRow).getByText("Every day at 03:00 UTC")).toBeTruthy();
    const nextRun = within(cleanupRow).getByText("in 5 hours");
    expect(nextRun.parentElement?.textContent).toBe("· next in 5 hours");
    expect(nextRun.getAttribute("title")).toMatch(/^\d{1,2} \w{3} \d{4}, \d{2}:\d{2} UTC$/);
    expect(within(cleanupRow).getByText("Running")).toBeTruthy();
    const reportRow = await row("Weekly report");
    expect(within(reportRow).getByText("Suspended")).toBeTruthy();
    expect(within(reportRow).getByText("Not run yet")).toBeTruthy();

    const failedRow = await row("Command");
    expect(within(failedRow).getByText("Failed")).toBeTruthy();
    expect(within(failedRow).getByText("1m 5s")).toBeTruthy();
    expect(screen.queryByText("Available after the first deploy.")).toBeNull();
});

it("lists a deleted job's runs under the name they had, marked deleted, not under the job that took its name", async () => {
    const deleted = run({
        id: "a0000000-0000-4000-8000-000000000008",
        job: "Old cleanup",
        trigger: "SCHEDULE",
        command: "node old-cleanup.js",
    });
    const renamed = run({
        id: "a0000000-0000-4000-8000-000000000007",
        cronJobId: "cleanup",
        job: "Hourly cleanup",
        trigger: "SCHEDULE",
    });
    getAppCronJobs.mockResolvedValue({ status: "success", data: view({ runs: [deleted, renamed] }) });
    renderTab();

    const deletedRow = await row("Old cleanup");
    expect(within(deletedRow).getByText("Deleted")).toBeTruthy();
    expect(within(deletedRow).getByText("node old-cleanup.js")).toBeTruthy();
    const renamedRow = await row("Hourly cleanup");
    expect(within(renamedRow).queryByText("Deleted")).toBeNull();
    expect(screen.queryByText("Command")).toBeNull();
});

it("shows a run its Server skipped, without a duration, and why", async () => {
    const skipped = run({
        id: "a0000000-0000-4000-8000-000000000009",
        cronJobId: "cleanup",
        trigger: "SCHEDULE",
        status: "SKIPPED",
        failure: "the previous run was still running",
    });
    getAppCronJobs.mockResolvedValue({ status: "success", data: view({ runs: [skipped] }) });
    renderTab();

    expect((await screen.findAllByText("Skipped")).length).toBeGreaterThan(0);
    expect(screen.queryByText(/1m 5s/)).toBeNull();
});

it("lets people who can only read the App see jobs without changing or running them", async () => {
    renderTab(true, false);

    expect(await row("Nightly cleanup")).toBeTruthy();
    expect(screen.getByText("Available after the first deploy.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Add cron job/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Run command/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Run now/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Cancel run/ })).toBeNull();
});

it("cancels a run its schedule started once confirmed, shows it as Cancelling, then as Cancelled", async () => {
    const id = "a0000000-0000-4000-8000-000000000003";
    const scheduled = { id, cronJobId: "cleanup", trigger: "SCHEDULE" as const };
    const answer = (patch: Partial<AppJobRun>) =>
        getAppCronJobs.mockResolvedValue({
            status: "success",
            data: view({ runs: [run({ ...scheduled, ...patch })] }),
        });
    const cancelButton = () => screen.queryByRole("button", { name: "Cancel run of Nightly cleanup" });
    answer({ status: "RUNNING", finishedAt: undefined });
    renderTab();
    await row("Nightly cleanup");

    confirm.mockResolvedValueOnce(false);
    await act(async () => fireEvent.click(cancelButton() as HTMLElement));
    expect(cancelRun).not.toHaveBeenCalled();

    answer({ status: "RUNNING", finishedAt: undefined, cancelRequestedAt: new Date() });
    confirm.mockResolvedValueOnce(true);
    await act(async () => fireEvent.click(cancelButton() as HTMLElement));
    expect(cancelRun).toHaveBeenCalledWith("web", id);
    expect(confirm.mock.lastCall?.[0]).toMatchObject({ okButton: "Cancel run", cancelButton: "Keep running" });
    // The job's last run and the run itself.
    expect(await screen.findAllByText("Cancelling")).toHaveLength(2);
    expect(cancelButton()).toBeNull();

    cleanup();
    answer({ status: "CANCELLED", exitCode: 143 });
    renderTab();
    expect(await screen.findAllByText("Cancelled")).toHaveLength(2);
    expect(cancelButton()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Logs" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/^Cancelled · /)).toBeTruthy();
    expect(within(dialog).queryByText(/Failed because/)).toBeNull();
});

it("cancels a run from its dialog, unless the reader may not change the App", async () => {
    const open = async () => {
        await row("Nightly cleanup");
        fireEvent.click(screen.getAllByRole("button", { name: "Logs" })[0] as HTMLElement);
        return within(await screen.findByRole("dialog"));
    };
    renderTab();
    const dialog = await open();
    confirm.mockResolvedValueOnce(true);
    await act(async () => fireEvent.click(dialog.getByRole("button", { name: "Cancel run of Nightly cleanup" })));
    expect(cancelRun).toHaveBeenCalledWith("web", "a0000000-0000-4000-8000-000000000003");

    cleanup();
    renderTab(true);
    expect((await open()).queryByRole("button", { name: /^Cancel run/ })).toBeNull();
});

it("runs a cron job now and shows the new run's output", async () => {
    renderTab();
    const cleanupRow = await row("Nightly cleanup");
    getAppCronJobs.mockResolvedValue({
        status: "success",
        data: view({ runs: [run({ id: "a0000000-0000-4000-8000-000000000001", cronJobId: "cleanup" })] }),
    });

    await act(async () => fireEvent.click(within(cleanupRow).getByRole("button", { name: /Run now/ })));

    expect(runCronJobNow).toHaveBeenCalledWith("web", "Nightly cleanup");
    expect(await screen.findByText("output of the new run")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Nightly cleanup · Run now" })).toBeTruthy();
});

it("opens a run's output with why it failed", async () => {
    renderTab();
    const failedRow = await row("Command");

    fireEvent.click(within(failedRow).getByRole("button", { name: "Logs" }));

    expect(await screen.findByText("Failed because the command exited with code 1.")).toBeTruthy();
    expect(await screen.findByText("output of the failed run")).toBeTruthy();
});

it("shows a command it just started while the Compute creates its container", async () => {
    renderTab();
    await row("Nightly cleanup");

    fireEvent.click(screen.getByRole("button", { name: "Started stub" }));

    expect(await screen.findByText("Starting the run")).toBeTruthy();
});

it("suspends a schedule and deletes a job only once confirmed", async () => {
    renderTab();
    const cleanupRow = await row("Nightly cleanup");
    const openMenu = () =>
        fireEvent.keyDown(within(cleanupRow).getByRole("button", { name: "More actions for Nightly cleanup" }), {
            key: "ArrowDown",
        });

    openMenu();
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Suspend schedule" })));
    expect(setCronJobEnabled).toHaveBeenCalledWith("web", { name: "Nightly cleanup", enabled: false });

    confirm.mockResolvedValueOnce(false);
    openMenu();
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete" })));
    expect(deleteCronJob).not.toHaveBeenCalled();

    confirm.mockResolvedValueOnce(true);
    openMenu();
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete" })));
    await waitFor(() => expect(deleteCronJob).toHaveBeenCalledWith("web", "Nightly cleanup"));
    const [question] = confirm.mock.lastCall ?? [];
    expect(question).toMatchObject({ okButton: "Delete cron job", destructive: true });
    expect(question.title).toBe("Delete Nightly cleanup?");
});

it("resumes a suspended schedule and reads the jobs again", async () => {
    renderTab();
    const reportRow = await row("Weekly report");

    fireEvent.keyDown(within(reportRow).getByRole("button", { name: "More actions for Weekly report" }), {
        key: "ArrowDown",
    });
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Resume schedule" })));
    expect(setCronJobEnabled).toHaveBeenCalledWith("web", { name: "Weekly report", enabled: true });
    await waitFor(() => expect(getAppCronJobs).toHaveBeenCalledTimes(2));
});

it("says why jobs or runs are missing", async () => {
    getAppCronJobs.mockResolvedValueOnce({
        status: "error",
        message: "You don't have access to this.",
    });
    renderTab();
    expect(await screen.findByText("You don't have access to this.")).toBeTruthy();
    cleanup();

    getAppCronJobs.mockResolvedValue({ status: "success", data: view({ runs: [] }) });
    renderTab();
    expect(await screen.findByText("No runs yet.")).toBeTruthy();
});

it("runs nothing before the first deploy, but cron jobs can still be added", async () => {
    renderTab(false, false);
    expect(await row("Nightly cleanup")).toBeTruthy();
    expect(screen.getByText("Available after the first deploy.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Add cron job/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Run command/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Run now/ })).toBeNull();
});

it("keeps cron jobs fastploy.yaml sets editable", async () => {
    renderManaged(<JobsTab app={app} readonly={false} everDeployed />, ["cronJobs"], { wrapper: api.wrapper });
    const cleanupRow = await row("Nightly cleanup");
    expect(within(cleanupRow).getByRole("button", { name: /Run now/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Add cron job/ })).toBeTruthy();
    expect(within(cleanupRow).getByRole("button", { name: /Edit/ })).toBeTruthy();
    expect(within(cleanupRow).getByRole("button", { name: /More actions/ })).toBeTruthy();
});
