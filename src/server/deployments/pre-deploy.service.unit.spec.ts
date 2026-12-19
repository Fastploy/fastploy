const mocks = vi.hoisted(() => ({
    tasks: { find: vi.fn(), start: vi.fn(), waitForEnd: vi.fn(), cancel: vi.fn(), output: vi.fn() },
    deployment: { findUnique: vi.fn() },
    ranApps: vi.fn(),
    dlog: vi.fn(),
    databases: vi.fn(),
    startBackup: vi.fn(),
    getBackup: vi.fn(),
}));

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));
vi.mock("../runtime/task.service", () => ({ default: mocks.tasks }));
vi.mock("../adapters/db.client", () => ({
    default: { client: { appDeployment: mocks.deployment, app: { count: mocks.ranApps } } },
}));
vi.mock("./deployment-logs.service", () => ({ dlog: mocks.dlog }));
vi.mock("./service-variables.service", () => ({
    default: { directory: (environmentId: string) => environmentId, databases: mocks.databases },
}));
vi.mock("../backups/manual-backup.service", () => ({ default: { startForApp: mocks.startBackup } }));
vi.mock("../backups/backup-catalog.service", () => ({ appBackupsService: { get: mocks.getBackup } }));

import type { Task } from "@prisma/client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { ServiceException } from "@/shared/model/service.exception.model";
import { APP_HOLDS_DATA } from "../apps/app-data.utils";
import preDeployService from "./pre-deploy.service";

const app = (preDeployCommand: string | null = "npx drizzle-kit migrate", preDeployBackup = false) =>
    createTestApp({
        preDeployCommand,
        preDeployBackup,
        variables: { DATABASE_URL: "postgres://db" },
        domains: [{ port: 3000 }],
    } as never);
const task = (ended: Partial<Task> = {}) =>
    ({
        id: "t0123456789ab",
        state: "RUNNING",
        exitCode: null,
        oomKilled: false,
        timedOut: false,
        cancelled: false,
        error: null,
        timeoutSeconds: 1800,
        finishedAt: null,
        ...ended,
    }) as Task;
const succeeded = task({ state: "SUCCEEDED", exitCode: 0, finishedAt: new Date() });

describe("PreDeployService", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.tasks.find.mockResolvedValue(null);
        mocks.tasks.start.mockResolvedValue(task());
        mocks.tasks.waitForEnd.mockResolvedValue(succeeded);
        mocks.tasks.output.mockResolvedValue({ output: "applied 2 migrations", outputTruncated: false });
        mocks.deployment.findUnique.mockResolvedValue({ status: "PENDING" });
    });

    it("does nothing without a command", async () => {
        await preDeployService.run("deploy-1", app("  "));
        expect(mocks.tasks.start).not.toHaveBeenCalled();
    });

    it("runs the command as a task of the Deployment and copies its output to the deploy log", async () => {
        await preDeployService.run("deploy-1", app());

        expect(mocks.tasks.start).toHaveBeenCalledWith({
            appId: "demo-app",
            deploymentId: "deploy-1",
            source: "pre-deploy-deploy-1",
            command: "npx drizzle-kit migrate",
            timeoutSeconds: 1800,
        });
        expect(mocks.dlog).toHaveBeenCalledWith("deploy-1", "Running pre-deploy step: npx drizzle-kit migrate");
        expect(mocks.dlog).toHaveBeenCalledWith("deploy-1", "applied 2 migrations\n", false, false);
        expect(mocks.dlog).toHaveBeenCalledWith("deploy-1", "Pre-deploy step finished.");
    });

    it("waits for a step a retried deploy already started instead of running it again", async () => {
        mocks.tasks.find.mockResolvedValue(task());
        await preDeployService.run("deploy-1", app());
        expect(mocks.tasks.start).not.toHaveBeenCalled();
        expect(mocks.tasks.waitForEnd).toHaveBeenCalledWith("t0123456789ab", expect.any(Function), 2_000);
    });

    it.each([
        [task({ state: "FAILED", exitCode: 1 }), "Pre-deploy step failed: the command exited with code 1."],
        [task({ state: "FAILED", timedOut: true }), "Pre-deploy step failed: it ran longer than 30 minutes."],
        [
            task({ state: "FAILED", error: "The image ghcr.io/acme/server could not be pulled: not found." }),
            "Pre-deploy step failed: its image could not be downloaded. The image ghcr.io/acme/server could not be pulled: not found.",
        ],
    ])("fails the deploy with what ended the step, after copying its output", async (ended, message) => {
        mocks.tasks.waitForEnd.mockResolvedValue({ ...ended, finishedAt: new Date() });
        await expect(preDeployService.run("deploy-1", app())).rejects.toMatchObject({
            name: "DeploymentFailedException",
            message,
        });
        expect(mocks.dlog).toHaveBeenCalledWith("deploy-1", "applied 2 migrations\n", false, false);
    });

    it("fails the deploy when no Server can run the step", async () => {
        mocks.tasks.start.mockRejectedValue(new ServiceException("No Server of this Compute can run it now."));
        await expect(preDeployService.run("deploy-1", app())).rejects.toMatchObject({
            name: "DeploymentFailedException",
            message: "Pre-deploy step failed: No Server of this Compute can run it now.",
        });
    });

    it("cancels the step once the Deployment is cancelled, and says it still runs every 30 seconds", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            mocks.tasks.waitForEnd.mockImplementation(async (_id: string, onWait: (task: Task) => Promise<void>) => {
                await onWait(task());
                mocks.deployment.findUnique.mockResolvedValue({ status: "CANCELLED" });
                vi.advanceTimersByTime(31_000);
                await onWait(task());
                await onWait(task());
                return task({ state: "FAILED", cancelled: true, finishedAt: new Date() });
            });
            await expect(preDeployService.run("deploy-1", app())).rejects.toThrow(
                "Pre-deploy step failed: it was cancelled.",
            );
        } finally {
            vi.useRealTimers();
        }
        expect(mocks.tasks.cancel).toHaveBeenCalledTimes(1);
        expect(mocks.dlog).toHaveBeenCalledWith("deploy-1", "Pre-deploy step still running (31s)");
    });

    describe("with backup: true", () => {
        const backup = (status: string, error: string | null = null) => ({ id: "run-1", status, error });

        beforeEach(() => {
            mocks.databases.mockResolvedValue([
                { id: "app-db", name: "db" },
                { id: "app-events", name: "events" },
            ]);
            mocks.startBackup.mockImplementation(async (_organizationId: string, appId: string) => ({
                id: `run-${appId}`,
            }));
            mocks.ranApps.mockResolvedValue(1);
        });

        it("skips a database that never ran, which holds nothing to back up, and runs the command", async () => {
            mocks.ranApps.mockImplementation(async ({ where }) => (where.id === "app-events" ? 0 : 1));
            mocks.getBackup.mockResolvedValue(backup("COMPLETED"));

            await preDeployService.run("deploy-1", app(undefined, true));

            expect(mocks.ranApps).toHaveBeenCalledWith({
                where: { id: "app-events", ...APP_HOLDS_DATA },
            });
            expect(mocks.startBackup.mock.calls).toEqual([["org-1", "app-db"]]);
            expect(mocks.dlog).toHaveBeenCalledWith(
                "deploy-1",
                "events has not run yet, so it holds nothing to back up.",
            );
            expect(mocks.tasks.start).toHaveBeenCalledOnce();
        });

        it("backs up every referenced database and waits for each before the command runs", async () => {
            mocks.getBackup.mockResolvedValueOnce(backup("RUNNING")).mockResolvedValue(backup("COMPLETED"));

            await preDeployService.run("deploy-1", app(undefined, true));

            expect(mocks.databases).toHaveBeenCalledWith("demo-environment", { DATABASE_URL: "postgres://db" });
            expect(mocks.startBackup).toHaveBeenCalledWith("org-1", "app-db");
            expect(mocks.startBackup).toHaveBeenCalledWith("org-1", "app-events");
            expect(mocks.getBackup).toHaveBeenCalledWith("org-1", "app-db", "run-app-db");
            expect(mocks.dlog).toHaveBeenCalledWith("deploy-1", "Backed up db: Backup run-app-db.");
            expect(mocks.dlog).toHaveBeenCalledWith("deploy-1", "Backed up events: Backup run-app-events.");
            expect(mocks.getBackup.mock.invocationCallOrder.at(-1)).toBeLessThan(
                mocks.tasks.start.mock.invocationCallOrder[0],
            );
        });

        it("runs the command without a Backup when the App references no database, or backup is off", async () => {
            mocks.databases.mockResolvedValue([]);
            await preDeployService.run("deploy-1", app(undefined, true));
            expect(mocks.dlog).toHaveBeenCalledWith(
                "deploy-1",
                "No database to back up: the App's variables reference none.",
            );
            await preDeployService.run("deploy-1", app());
            expect(mocks.databases).toHaveBeenCalledTimes(1);
            expect(mocks.startBackup).not.toHaveBeenCalled();
            expect(mocks.tasks.start).toHaveBeenCalledTimes(2);
        });

        it.each([
            [backup("FAILED", "Fastploy Backups is full."), "Fastploy Backups is full."],
            [backup("FAILED"), "the Backup failed."],
            [backup("CANCELLED"), "the Backup was cancelled."],
            [undefined, "the Backup failed."],
        ])("fails the deploy before the command runs when a Backup does not complete", async (answer, reason) => {
            mocks.getBackup.mockResolvedValue(answer);

            await expect(preDeployService.run("deploy-1", app(undefined, true))).rejects.toMatchObject({
                name: "DeploymentFailedException",
                message: `Backing up db failed, so the pre-deploy command did not run: ${reason}`,
            });
            expect(mocks.tasks.start).not.toHaveBeenCalled();
        });

        it("fails the deploy when a Backup cannot start", async () => {
            mocks.startBackup.mockRejectedValueOnce(new Error("This database has no backup schedule running."));
            mocks.getBackup.mockResolvedValue(backup("COMPLETED"));
            await expect(preDeployService.run("deploy-1", app(undefined, true))).rejects.toThrow(
                "Backing up db failed, so the pre-deploy command did not run: This database has no backup schedule running.",
            );
            expect(mocks.tasks.start).not.toHaveBeenCalled();
        });

        it("waits for a Backup that takes hours, until the deployment is cancelled", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            onTestFinished(() => void vi.useRealTimers());
            let hours = 0;
            mocks.getBackup.mockImplementation(async () => {
                vi.advanceTimersByTime(60 * 60_000);
                hours += 1;
                return backup(hours >= 12 ? "COMPLETED" : "RUNNING");
            });
            await preDeployService.run("deploy-1", app(undefined, true));
            expect(mocks.tasks.start).toHaveBeenCalledOnce();

            mocks.getBackup.mockResolvedValue(backup("RUNNING"));
            mocks.deployment.findUnique.mockResolvedValue({ status: "CANCELLED" });
            await expect(preDeployService.run("deploy-1", app(undefined, true))).rejects.toThrow(
                "the deployment was cancelled.",
            );
            expect(mocks.tasks.start).toHaveBeenCalledOnce();
        });

        it("does not back up again for a retried deploy whose step already started", async () => {
            mocks.tasks.find.mockResolvedValue(task());
            await preDeployService.run("deploy-1", app(undefined, true));
            expect(mocks.startBackup).not.toHaveBeenCalled();
        });
    });
});
