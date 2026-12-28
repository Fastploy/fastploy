import fileStackService from "@/server/stacks/file/file-stack.service";
import stackLifecycleService from "@/server/stacks/stack-lifecycle.service";
import alertMonitorService from "./jobs/alert-monitor.service";
import appDeletionReconcilerService from "./jobs/app-deletion-reconciler.service";
import appDomainReconcilerService from "./jobs/app-domain-reconciler.service";
import appLogArchiveService from "./jobs/app-log-archive.service";
import autoscalerService from "./jobs/autoscaler.service";
import backupSchedulerService from "./jobs/backup-scheduler.service";
import buildRunnerService from "./jobs/build-runner.service";
import certificateIssuerService from "./jobs/certificate-issuer.service";
import controlPlaneHealthService from "./jobs/control-plane-health.service";
import deploymentImageCopyService from "./jobs/deployment-image-copy.service";
import maintenanceService from "./jobs/maintenance.service";
import metricsCollectorService from "./jobs/metrics-collector.service";
import nodeCleanupReconcilerService from "./jobs/node-cleanup-reconciler.service";
import plannedExtensionsService from "./jobs/planned-extensions.service";
import pooledDatabasesService from "./jobs/pooled-databases.service";
import runtimeReconcilerService from "./jobs/runtime-reconciler.service";
import scheduleService from "./jobs/schedule.service";
import serverHealthService from "./jobs/server-health.service";
import serverSecurityMonitorService from "./jobs/server-security-monitor.service";
import stackDeploymentRunner from "./jobs/stack-deployment-runner.service";
import systemUpdateRunnerService from "./jobs/system-update-runner.service";
import zeeliVaultChangeWatchService from "./jobs/zeeli-vault-change-watch.service";
import { WorkerLeadership } from "./leader";
import { listenForSignals } from "./signals";

let stopListening: (() => Promise<void>) | undefined;

/** A next start must not run them alongside. */
const JOBS_STOP_MS = 60_000;

/**
 * Listens first, finishes what an earlier process left half done, starts the schedules, and last writes its first
 * heartbeat, which `/api/health` waits for.
 */
export async function startWorker(): Promise<void> {
    // Listening first: what is queued from now on is signalled, what was queued before is read below.
    stopListening = await listenForSignals();
    await recoverInterruptedWork();
    configureSchedules();
    await controlPlaneHealthService.writeHeartbeat();
    console.log("Worker started.");
}

/**
 * Waits up to a minute for cron jobs under way. Work that runs longer holds a lock of its own, which the next start
 * leaves alone.
 */
export async function stopWorker(): Promise<void> {
    scheduleService.cancelAllJobs();
    const stop = stopListening;
    stopListening = undefined;
    await stop?.();
    await scheduleService.whenIdle(JOBS_STOP_MS);
}

/**
 * With `FP_ROLE=all` the API's process runs it too; `FP_ROLE=worker` runs it alone and exits when it loses the lock.
 * Returns what stops it.
 */
export function runWorker({ exitOnLoss }: { exitOnLoss: boolean }): () => Promise<void> {
    const leadership = new WorkerLeadership(startWorker, stopWorker, { exitOnLoss });
    leadership.start();
    return () => leadership.stop();
}

async function recoverInterruptedWork() {
    await backupSchedulerService.reconcile();
    await stackLifecycleService.reconcile();
    await stackDeploymentRunner.runQueued();
}

function configureSchedules() {
    backupSchedulerService.configure();
    appDeletionReconcilerService.configure();
    nodeCleanupReconcilerService.configure();
    maintenanceService.configureMaintenanceCronJobs();
    appDomainReconcilerService.configure();
    certificateIssuerService.configure();
    zeeliVaultChangeWatchService.configure();
    appLogArchiveService.configureCronJobs();
    alertMonitorService.configure();
    metricsCollectorService.configure();
    serverSecurityMonitorService.configure();
    systemUpdateRunnerService.configure();
    controlPlaneHealthService.configure();
    runtimeReconcilerService.configure();
    pooledDatabasesService.configure();
    plannedExtensionsService.configure();
    autoscalerService.configure();
    buildRunnerService.configure();
    deploymentImageCopyService.configure();
    serverHealthService.configure();
    // A Stack operation is signalled when queued, and a signal can be lost: what is queued runs within a minute.
    scheduleService.scheduleJob("stack-operations", "* * * * *", () => stackLifecycleService.reconcile());
    // A push that arrived while its Environment deployed goes out soon after that deployment ends.
    scheduleService.scheduleJob("queued-pushes", "*/10 * * * * *", () => fileStackService.deployQueuedPushes());
}
