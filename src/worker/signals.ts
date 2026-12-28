import agentWorkService from "@/server/compute/agent-work.service";
import systemUpdateService from "@/server/compute/system-update.service";
import { appDeletionSignal } from "@/server/signals/app-deletion.signal";
import { backupSchedulesSignal } from "@/server/signals/backup-schedules.signal";
import { backupTaskSignal } from "@/server/signals/backup-task.signal";
import { buildSignal } from "@/server/signals/build.signal";
import { imageCopySignal } from "@/server/signals/image-copy.signal";
import { nodeWorkSignal } from "@/server/signals/node-work.signal";
import { replicaSignal } from "@/server/signals/replica.signal";
import { rolloutSignal } from "@/server/signals/rollout.signal";
import { serverConnectedSignal } from "@/server/signals/server-connected.signal";
import { stackDeploymentSignal } from "@/server/signals/stack-deployment.signal";
import { stackLifecycleSignal } from "@/server/signals/stack-lifecycle.signal";
import { systemUpdateSignal } from "@/server/signals/system-update.signal";
import stackLifecycleService from "@/server/stacks/stack-lifecycle.service";
import appDeletionReconcilerService from "./jobs/app-deletion-reconciler.service";
import backupSchedulerService from "./jobs/backup-scheduler.service";
import backupTasksService from "./jobs/backup-tasks.service";
import buildRunnerService from "./jobs/build-runner.service";
import deploymentImageCopyService from "./jobs/deployment-image-copy.service";
import runtimeReconcilerService from "./jobs/runtime-reconciler.service";
import stackDeploymentRunner from "./jobs/stack-deployment-runner.service";

/**
 * Each channel's second handler runs after the listening connection came back: a signal sent while it was down is lost,
 * so the worker reads the rows the signal would have pointed at.
 */
export async function listenForSignals(): Promise<() => Promise<void>> {
    const stops = await Promise.all([
        stackDeploymentSignal.listen(
            ({ stackDeploymentId }) => stackDeploymentRunner.run(stackDeploymentId),
            () => stackDeploymentRunner.runQueued(),
        ),
        stackLifecycleSignal.listen(
            ({ operationId }) => stackLifecycleService.run(operationId),
            () => stackLifecycleService.reconcile(),
        ),
        rolloutSignal.listen(
            ({ appId }) => runtimeReconcilerService.follow(appId),
            () => runtimeReconcilerService.tick(),
        ),
        replicaSignal.listen(
            ({ serverId, replicaIds, complete }) =>
                runtimeReconcilerService.replicasChanged(serverId, complete ? replicaIds : undefined),
            () => runtimeReconcilerService.tick(),
        ),
        serverConnectedSignal.listen(
            ({ serverId }) => runtimeReconcilerService.serverConnected(serverId),
            () => runtimeReconcilerService.serverConnected(),
        ),
        buildSignal.listen(
            ({ deploymentId }) => buildRunnerService.changed(deploymentId),
            () => buildRunnerService.tick(),
        ),
        imageCopySignal.listen(
            ({ appId, deploymentId }) => deploymentImageCopyService.copy(appId, deploymentId),
            () => deploymentImageCopyService.copyAwaiting(),
        ),
        backupSchedulesSignal.listen(
            () => backupSchedulerService.reconcile(),
            () => backupSchedulerService.reconcile(),
        ),
        backupTaskSignal.listen(
            ({ taskId }) => backupTasksService.recordEnded(taskId),
            () => backupTasksService.reconcileOpen(),
        ),
        appDeletionSignal.listen(
            () => appDeletionReconcilerService.reconcile(),
            () => appDeletionReconcilerService.reconcile(),
        ),
        systemUpdateSignal.listen(
            ({ computeId }) => systemUpdateService.reported(computeId),
            () => systemUpdateService.advanceRuns(),
        ),
        // New work for a protocol 1 Server goes through its session at once; Agents long-poll the API.
        nodeWorkSignal.listen(
            ({ nodeId, kinds }) => agentWorkService.deliver(nodeId, { kinds }),
            () => agentWorkService.reconcile(),
        ),
    ]);
    return async () => {
        await Promise.all(stops.map((stop) => stop()));
    };
}
