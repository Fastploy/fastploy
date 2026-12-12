import { act, cleanup, fireEvent, render as renderInDom, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { appContracts } from "@/shared/contracts/app";
import CronJobEditDialog from "./cron-job-edit-dialog";
import JobRunDialog from "./job-run-dialog";
import RunCommandDialog from "./run-command-dialog";

/** The fake routes answer `{ status, data }` or `{ status: "error", message }`. */
const mocks = { saveCronJob: vi.fn(), runCommand: vi.fn(), getRunOutput: vi.fn() };
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/web/components/custom/choice-select", () => ({
    ChoiceSelect: ({
        value,
        options,
        onValueChange,
        triggerProps,
    }: {
        value: string;
        options: { value: string; label: string }[];
        onValueChange: (value: string) => void;
        triggerProps?: { "aria-label"?: string };
    }) => (
        <select
            aria-label={triggerProps?.["aria-label"]}
            value={value}
            onChange={(event) => onValueChange(event.target.value)}
        >
            {options.map((option) => (
                <option key={option.value} value={option.value}>
                    {option.label}
                </option>
            ))}
        </select>
    ),
}));

let api = createTestApi();
const render = (ui: React.ReactElement) => renderInDom(ui, { wrapper: settingsWrapper(api) });
const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
const change = (label: string, to: string) => fireEvent.change(screen.getByLabelText(label), { target: { value: to } });

beforeEach(() => {
    api = createTestApi();
    api.answer(
        appContracts.saveCronJob,
        settingRoute(async (body, appId) => {
            const { id, ...job } = body as { id?: string };
            const result = await mocks.saveCronJob(job, appId, id);
            return result?.status === "error" ? result : { status: "success", data: { message: "Saved" } };
        }),
    );
    api.answer(
        appContracts.runCommand,
        settingRoute(async (body, appId) => {
            const result = await mocks.runCommand(body, appId);
            return result?.status === "error" ? result : { status: "success", data: { runId: result.data } };
        }),
    );
    api.answer(appContracts.getRunOutput, async ({ params }) => {
        const result = await mocks.getRunOutput(params.appId, params.runId);
        return { output: result.data };
    });
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

const stored = {
    id: "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
    appId: "web",
    name: "Nightly cleanup",
    schedule: "30 * * * *",
    command: "node cleanup.js",
    enabled: false,
    timeoutMinutes: 15,
    createdAt: new Date(0),
    updatedAt: new Date(0),
};

async function open(button: string) {
    await act(async () => fireEvent.click(screen.getByRole("button", { name: button })));
}

describe("CronJobEditDialog", () => {
    it("picks the schedule from presets or as cron, and saves a new cron job", async () => {
        mocks.saveCronJob.mockResolvedValue({ status: "success" });
        render(
            <CronJobEditDialog appId="web">
                <button type="button">Add</button>
            </CronJobEditDialog>,
        );
        await open("Add");

        expect([value("Schedule"), value("Time")]).toEqual(["daily", "03:00"]);
        expect(screen.getByText("Times in UTC.")).toBeTruthy();
        change("Schedule", "weekly");
        change("Weekday", "1");
        change("Time", "04:00");
        change("Schedule", "custom");
        expect(value("Cron expression")).toBe("0 4 * * 1");
        change("Cron expression", "*/15 * * * *");
        expect(await screen.findByText("Every 15 minutes")).toBeTruthy();
        change("Cron expression", "every day");
        expect(await screen.findByText(/Five fields in UTC/)).toBeTruthy();
        change("Cron expression", "0 4 * * 1");
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Weekly report" } });
        fireEvent.change(screen.getByRole("textbox", { name: "Command" }), { target: { value: "npm run report" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));

        await waitFor(() =>
            expect(mocks.saveCronJob).toHaveBeenCalledWith(
                {
                    name: "Weekly report",
                    schedule: "0 4 * * 1",
                    command: "npm run report",
                    enabled: true,
                    timeoutMinutes: 60,
                },
                "web",
                undefined,
            ),
        );
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Cron job saved"));
    });

    it("edits a stored job and shows why the Compute refused it", async () => {
        mocks.saveCronJob.mockResolvedValue({
            status: "error",
            message: "This App already has a cron job with this name.",
        });
        render(
            <CronJobEditDialog appId="web" cronJob={stored}>
                <button type="button">Edit</button>
            </CronJobEditDialog>,
        );
        await open("Edit");

        expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Nightly cleanup");
        expect(value("Schedule")).toBe("custom");
        expect(screen.getByText("Every hour at :30")).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })));

        expect(await screen.findByText("This App already has a cron job with this name.")).toBeTruthy();
        expect(mocks.saveCronJob).toHaveBeenCalledWith(
            expect.objectContaining({ name: "Nightly cleanup", enabled: false, timeoutMinutes: 15 }),
            "web",
            "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b",
        );
    });
});

describe("RunCommandDialog", () => {
    it("starts the command and hands its run over", async () => {
        mocks.runCommand.mockResolvedValue({ status: "success", data: "a0000000-0000-4000-8000-000000000006" });
        const onStarted = vi.fn();
        render(
            <RunCommandDialog appId="web" onStarted={onStarted}>
                <button type="button">Run command</button>
            </RunCommandDialog>,
        );
        await open("Run command");

        fireEvent.change(screen.getByRole("textbox", { name: "Command" }), { target: { value: "npm run db:seed" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Run" })));

        await waitFor(() => expect(onStarted).toHaveBeenCalledWith("a0000000-0000-4000-8000-000000000006"));
        expect(mocks.runCommand).toHaveBeenCalledWith({ command: "npm run db:seed" }, "web");
    });

    it("keeps the dialog open with the reason a command could not start", async () => {
        mocks.runCommand.mockResolvedValue({
            status: "error",
            message: "Deploy this App first. Jobs run its current Deployment.",
        });
        const onStarted = vi.fn();
        render(
            <RunCommandDialog appId="web" onStarted={onStarted}>
                <button type="button">Run command</button>
            </RunCommandDialog>,
        );
        await open("Run command");

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Run" })));
        expect(await screen.findByText("Enter a command.")).toBeTruthy();
        expect(mocks.runCommand).not.toHaveBeenCalled();

        fireEvent.change(screen.getByRole("textbox", { name: "Command" }), { target: { value: "ls" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Run" })));
        expect(await screen.findByText("Deploy this App first. Jobs run its current Deployment.")).toBeTruthy();
        expect(onStarted).not.toHaveBeenCalled();
    });
});

describe("JobRunDialog", () => {
    it("shows the output Fastploy kept once the run ended, with why it failed", async () => {
        mocks.getRunOutput.mockResolvedValue({
            status: "success",
            data: "2026-10-20T03:00:05Z connecting\n2026-10-20T03:00:59Z report failed\n",
        });
        render(
            <JobRunDialog
                appId="web"
                open
                title="nightly-report"
                readonly
                onClose={vi.fn()}
                run={{
                    id: "a0000000-0000-4000-8000-000000000005",
                    trigger: "SCHEDULE",
                    command: "node report.js",
                    status: "FAILED",
                    startedAt: new Date("2026-10-20T03:00:02Z"),
                    finishedAt: new Date("2026-10-20T03:01:00Z"),
                    exitCode: 1,
                    failureReason: "EXIT_CODE",
                    failure: "the command exited with code 1.",
                }}
            />,
        );
        expect(await screen.findByText("report failed")).toBeTruthy();
        expect(screen.getByText("Failed because the command exited with code 1.")).toBeTruthy();
        expect(mocks.getRunOutput).toHaveBeenCalledWith("web", "a0000000-0000-4000-8000-000000000005");
    });

    it("shows a running run's output from its Server as it prints, then what Fastploy kept", async () => {
        mocks.getRunOutput
            .mockResolvedValueOnce({ status: "success", data: "2026-10-20T03:00:03Z migrating users\n" })
            .mockResolvedValue({
                status: "success",
                data: "2026-10-20T03:00:03Z migrating users\n2026-10-20T03:00:06Z migrating orders\n",
            });
        const running = {
            id: "a0000000-0000-4000-8000-000000000006",
            trigger: "PERSON" as const,
            command: "./migrate.sh",
            status: "RUNNING" as const,
            startedAt: new Date("2026-10-20T03:00:02Z"),
        };
        const dialog = (run: typeof running | (Omit<typeof running, "status"> & { status: "SUCCEEDED" })) => (
            <JobRunDialog appId="web" open title="Command" readonly onClose={vi.fn()} run={run} />
        );
        const view = render(dialog(running));
        expect(await screen.findByText("migrating users")).toBeTruthy();
        expect(await screen.findByText("migrating orders", undefined, { timeout: 4_000 })).toBeTruthy();
        view.rerender(dialog({ ...running, status: "SUCCEEDED" }));
        expect(await screen.findByText("migrating orders")).toBeTruthy();
    });

    it("counts a running run's time each second", async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
        try {
            vi.setSystemTime(new Date("2026-10-20T03:00:05Z"));
            mocks.getRunOutput.mockResolvedValue({ status: "success", data: "" });
            render(
                <JobRunDialog
                    appId="web"
                    open
                    title="Command"
                    readonly
                    onClose={vi.fn()}
                    run={{
                        id: "a0000000-0000-4000-8000-000000000007",
                        trigger: "PERSON",
                        command: "./seed.sh",
                        status: "RUNNING",
                        startedAt: new Date("2026-10-20T03:00:02Z"),
                    }}
                />,
            );
            expect(screen.getByText("Running · 3s")).toBeTruthy();
            await act(async () => vi.advanceTimersByTime(2_000));
            expect(screen.getByText("Running · 5s")).toBeTruthy();
        } finally {
            vi.useRealTimers();
        }
    });
});
