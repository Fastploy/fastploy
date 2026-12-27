import type { appDatabaseContracts } from "@/shared/contracts/app/app-database";
import type { appJobsContracts } from "@/shared/contracts/app/app-jobs";
import type { appStorageContracts } from "@/shared/contracts/app/app-storage";
import type { buildsContracts } from "@/shared/contracts/app/builds";
import type { deploymentsContracts } from "@/shared/contracts/app/deployments";
import type { stackFilesContracts } from "@/shared/contracts/app/stack-files";
import type { Fixture, OrganizationIds } from "./matrix.utils";

const INSTALLATION = "7d2c4b8e-1f3a-4c5d-9e6f-0a1b2c3d4e5f";

export function appRuntimeFixtures(ids: OrganizationIds) {
    const app = { params: { appId: ids.appId } };
    const job = { params: { appId: ids.appId, name: "nightly" } };
    const volume = { params: { volumeId: ids.volumeId } };
    const stack = { params: { stackId: ids.stackId } };
    const jobFields = { name: "nightly", schedule: "0 3 * * *", command: "ls", enabled: true, timeoutMinutes: 60 };
    return {
        getAppCronJobs: app,
        saveCronJob: { ...app, body: jobFields },
        setCronJobEnabled: { ...job, body: { enabled: false } },
        deleteCronJob: job,
        runCronJobNow: job,
        runCommand: { ...app, body: { command: "ls" } },
        cancelRun: { params: { appId: ids.appId, runId: ids.runId } },
        getRunOutput: { params: { appId: ids.appId, runId: ids.runId } },
        getDatabaseCredentials: app,
        saveConnectionPooling: { ...app, body: { connectionPooling: false, connectionPoolSize: 20 } },
        setPublicAccess: { ...app, body: { enabled: false } },
        listPostgresExtensions: app,
        installPostgresExtension: { ...app, body: { name: "pgcrypto" } },
        removePostgresExtension: { ...app, query: { name: "pgcrypto" } },
        getDatabaseServer: app,
        chooseDatabaseServer: { ...app, body: { serverId: null } },
        getDatabaseUpgrade: app,
        upgradeDatabase: { ...app, body: { version: "19" } },
        undoDatabaseUpgrade: app,
        saveVolume: { ...app, body: { containerMountPath: "/cache", size: 512 } },
        deleteVolume: volume,
        downloadVolumeData: volume,
        getVolumeMoveOptions: volume,
        moveVolume: { ...volume, body: { serverId: "server-of-no-one" } },
        cancelVolumeMove: volume,
        listRestorePoints: volume,
        createRestorePoint: { ...volume, body: { label: "before upgrade" } },
        deleteRestorePoint: { params: { snapshotId: ids.snapshotId } },
        restoreRestorePoint: { params: { snapshotId: ids.snapshotId } },
        getAppVolumeUsage: app,
        getDatabaseSpace: app,
        getShareableVolumes: app,
        getServerLoss: app,
        restoreOnAnotherServer: { ...app, body: { serverId: "server-of-no-one" } },
        listReturnedVolumes: app,
        downloadReturnedVolume: { params: { handle: ids.returnedHandle } },
        getPreparedDownload: { query: { ticket: "forged" } },
        saveFileMount: { ...app, body: { containerMountPath: "/app/config.json", content: "{}" } },
        deleteFileMount: { ...app, query: { fileMountId: "file-mount-of-no-one" } },
        listBuilds: {},
        stopBuild: { params: { buildId: ids.buildName } },
        listDeployments: {},
        getDeploymentsSummary: {},
        getDeployment: { params: { deploymentId: ids.deploymentId } },
        getStackPage: stack,
        proposeDriftToFile: stack,
        setStackSecret: { ...stack, body: { service: "web", name: "STRIPE_KEY", value: "sk" } },
        exportEnvironmentToRepository: {
            params: { projectId: ids.projectId },
            body: { environmentId: ids.environmentId, githubAppInstallationId: INSTALLATION, githubRepositoryId: "7" },
        },
        overrideFileFields: { ...app, body: { fields: ["replicas"] } },
        proposeFileChanges: { ...app, body: { fields: ["replicas"], mode: "write" } },
    } satisfies Record<
        | keyof typeof appJobsContracts
        | keyof typeof appDatabaseContracts
        | keyof typeof appStorageContracts
        | keyof typeof buildsContracts
        | keyof typeof deploymentsContracts
        | keyof typeof stackFilesContracts,
        Fixture
    > as Record<string, Fixture>;
}
