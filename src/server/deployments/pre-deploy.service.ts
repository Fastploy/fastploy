import { setTimeout as delay } from "node:timers/promises";
import type { Task } from "@prisma/client";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { appBackupsService } from "../backups/backup-catalog.service";
import backupExecutionService from "../backups/backup-execution.service";
import { taskFailure } from "../jobs/job-run-failure.utils";
import taskService from "../runtime/task.service";
import { dlog } from "./deployment-logs.service";
import serviceVariablesService from "./service-variables.service";

const PRE_DEPLOY_TIMEOUT_SECONDS = 30 * 60;
const POLL_MS = 2_000;
const PROGRESS_EVERY_MS = 30_000;
/** As long as `fastploy backups run` waits. */
const BACKUP_TIMEOUT_MS = 60 * 60_000;

/** One task per deploy, so a retried deploy waits for the step it already started instead of running it twice. */
const preDeploySource = (deploymentId: string) => `pre-deploy-${deploymentId}`;

/**
 * Runs on one of its Compute's Servers with the Deployment's image, variables and files but no Volumes, which the
 * running version may hold. A failed step stops the deploy and the running version keeps serving.
 */
class PreDeployService {
    async run(deploymentId: string, app: AppExecutionModel) {
        const command = app.preDeployCommand?.trim();
        if (!command) return;
        await dlog(deploymentId, `Running pre-deploy step: ${command}`);
        const source = preDeploySource(deploymentId);
        let task = await taskService.find(source);
        if (!task) {
            if (app.preDeployBackup) await this.backUpDatabases(deploymentId, app);
            task = await taskService
                .start({
                    appId: app.id,
                    deploymentId,
                    source,
                    command,
                    timeoutSeconds: PRE_DEPLOY_TIMEOUT_SECONDS,
                })
                .catch((error: unknown) => {
                    throw new DeploymentFailedException(
                        `Pre-deploy step failed: ${error instanceof Error ? error.message : String(error)}`,
                        "PREDEPLOY",
                    );
                });
        }
        const ended = await this.waitForEnd(deploymentId, task);
        await this.copyLogs(deploymentId, ended);
        if (ended.state !== "SUCCEEDED")
            throw new DeploymentFailedException(`Pre-deploy step failed: ${taskFailure(ended).message}`, "PREDEPLOY");
        await dlog(deploymentId, "Pre-deploy step finished.");
    }

    /**
     * So a migration that goes wrong can be restored away. A retried deploy whose step already started does not back up
     * again.
     */
    private async backUpDatabases(deploymentId: string, app: AppExecutionModel) {
        const directory = serviceVariablesService.directory(app.environmentId);
        const databases = await serviceVariablesService.databases(directory, app.variables);
        if (!databases.length) {
            await dlog(deploymentId, "No database to back up: the App's variables reference none.");
            return;
        }
        const organizationId = app.project.organizationId;
        await Promise.all(
            databases.map(async (database) => {
                await dlog(deploymentId, `Backing up ${database.name} before the pre-deploy step...`);
                const run = await backupExecutionService
                    .startManualForApp(organizationId, database.id)
                    .catch((error: unknown) => {
                        throw backupFailed(database.name, error instanceof Error ? error.message : String(error));
                    });
                await this.waitForBackup(deploymentId, organizationId, database, run.id);
            }),
        );
    }

    /** Any outcome but completion fails the deploy. */
    private async waitForBackup(
        deploymentId: string,
        organizationId: string,
        database: { id: string; name: string },
        backupId: string,
    ) {
        const deadline = Date.now() + BACKUP_TIMEOUT_MS;
        for (;;) {
            const backup = await appBackupsService.get(organizationId, database.id, backupId);
            if (backup?.status === "COMPLETED")
                return dlog(deploymentId, `Backed up ${database.name}: Backup ${backupId}.`);
            if (backup?.status === "CANCELLED") throw backupFailed(database.name, "the Backup was cancelled.");
            if (!backup || backup.status === "FAILED")
                throw backupFailed(database.name, backup?.error ?? "the Backup failed.");
            if (Date.now() > deadline)
                throw backupFailed(
                    database.name,
                    `the Backup did not finish within ${BACKUP_TIMEOUT_MS / 60_000} minutes.`,
                );
            await delay(POLL_MS);
        }
    }

    /** Says every 30 seconds that it still runs. A Deployment cancelled meanwhile cancels the step. */
    private async waitForEnd(deploymentId: string, task: Task) {
        const started = Date.now();
        let reported = started;
        let cancelled = false;
        return taskService.waitForEnd(
            task.id,
            async () => {
                if (!cancelled && (await this.cancelled(deploymentId))) {
                    cancelled = true;
                    await taskService.cancel(task.id);
                }
                if (Date.now() - reported < PROGRESS_EVERY_MS) return;
                reported = Date.now();
                await dlog(deploymentId, `Pre-deploy step still running (${Math.round((reported - started) / 1000)}s)`);
            },
            POLL_MS,
        );
    }

    private async cancelled(deploymentId: string) {
        const deployment = await dataAccess.client.appDeployment.findUnique({
            where: { id: deploymentId },
            select: { status: true },
        });
        return deployment?.status === "CANCELLED";
    }

    private async copyLogs(deploymentId: string, task: Task) {
        const { output } = await taskService.output(task, null);
        if (output) await dlog(deploymentId, output.endsWith("\n") ? output : `${output}\n`, false, false);
    }
}

function backupFailed(database: string, reason: string) {
    return new DeploymentFailedException(
        `Backing up ${database} failed, so the pre-deploy command did not run: ${reason}`,
    );
}

const preDeployService = new PreDeployService();
export default preDeployService;
