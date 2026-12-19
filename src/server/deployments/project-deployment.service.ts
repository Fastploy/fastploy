import {
    appPendingChanges,
    changedVariableNames,
    pendingChangesNeedBuild,
    zeeliVaultValuesChanged,
} from "@/server/deployments/app-pending-changes.utils";
import type { PendingAppChange } from "@/shared/contracts/app/projects";
import { type DeploymentOrigin, FAILED_DEPLOY_CHANGE, keepsRunningCommit } from "@/shared/model/deployment-info.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { ZEELI_VAULT_PENDING_CHANGE } from "@/shared/model/zeeli-vault.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { isConfiguredSource } from "@/shared/utils/git-source.utils";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import stackService from "../stacks/stack.service";
import appDeploymentService, { decodeComparableSnapshot } from "./app-deployment.service";

const DEPLOY_CONCURRENCY = 4;
/** Why an App added without a source can't deploy, as its own Deploy button says. */
const NO_SOURCE = "Choose a source first.";
type ProjectDeploymentResult = { appId?: string; name: string; deploymentId?: string; error?: string };
type DeployableApp = {
    id: string;
    name: string;
    stackMemberships: { stackId: string; stack: { name: string } }[];
};

function startError(error: unknown) {
    return error instanceof Error ? error.message : "Deployment could not start.";
}

class ProjectDeploymentService {
    async getPending(
        organizationId: string,
        environmentId: string,
        allowedAppIds: string[],
    ): Promise<PendingAppChange[]> {
        const apps = await dataAccess.client.app.findMany({
            where: {
                id: { in: allowedAppIds },
                environmentId,
                deletionStatus: null,
                project: { organizationId },
            },
            select: { id: true, name: true, vaultDigest: true },
        });
        if (apps.length === 0) return [];
        const appIds = apps.map(({ id }) => id);
        const [{ snapshots, problems }, delivered, failed] = await Promise.all([
            appService.getSnapshotsForEnvironment(environmentId, appIds),
            this.getLastDelivered(appIds),
            this.getLatestFailed(appIds),
        ]);
        const currentById = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot]));
        return apps.flatMap((app): PendingAppChange[] => {
            const previous = delivered.get(app.id);
            // Its changes can't be compared, and a deploy would stop on the same problem: it is listed with it.
            const problem = problems.get(app.id);
            if (problem) return [{ appId: app.id, name: app.name, changes: [], isNew: !previous, problem }];
            const current = currentById.get(app.id);
            if (!current) return [];
            if (!isConfiguredSource(current))
                return [{ appId: app.id, name: app.name, changes: [], isNew: !previous, problem: NO_SOURCE }];
            const before = previous ? decodeComparableSnapshot(previous.encryptedApp) : undefined;
            const changes = appPendingChanges(current, before);
            if (zeeliVaultValuesChanged(app.vaultDigest, previous)) changes.push(ZEELI_VAULT_PENDING_CHANGE);
            // Deploy retries a failed deploy even when nothing changed since, as a fix may be on the branch.
            if (failed.has(app.id)) changes.push(FAILED_DEPLOY_CHANGE);
            if (changes.length === 0) return [];
            const needsBuild = pendingChangesNeedBuild(changes, current, before);
            const variables = changes.includes("Variables") ? changedVariableNames(current, before) : [];
            return [
                {
                    appId: app.id,
                    name: app.name,
                    changes: [...new Set(changes)],
                    isNew: !previous,
                    needsBuild,
                    ...(variables.length > 0 && { variables }),
                },
            ];
        });
    }

    async changesOf(organizationId: string, appId: string) {
        const app = await dataAccess.client.app.findFirst({
            where: { id: appId, project: { organizationId } },
            select: { environmentId: true },
        });
        if (!app) return [];
        const [pending] = await this.getPending(organizationId, app.environmentId, [appId]);
        return pending?.changes ?? [];
    }

    /**
     * A Git App whose settings changed keeps the commit it runs; only a deploy without changes or a changed source
     * moves to the branch's newest commit, which undefined stands for.
     */
    async keptRevision(appId: string, changes: string[]) {
        return keepsRunningCommit(changes) ? await appDeploymentService.getRunningRevision(appId) : undefined;
    }

    private async getLatestFailed(appIds: string[]) {
        const latest = await dataAccess.client.appDeployment.findMany({
            where: { appId: { in: appIds } },
            orderBy: { sequence: "desc" },
            distinct: ["appId"],
            select: { appId: true, status: true },
        });
        return new Set(latest.filter(({ status }) => status === "ERROR").map(({ appId }) => appId));
    }

    /**
     * A failed stack reservation never runs, so it does not count. An open one whose last attempt hit an error that may
     * pass still counts until it gives up and ends as ERROR.
     */
    private async getLastDelivered(appIds: string[]) {
        const failedReservations = await dataAccess.client.stackDeploymentApp.findMany({
            where: { appId: { in: appIds }, stackDeployment: { status: "ERROR" } },
            select: { deploymentId: true },
        });
        // Prisma applies distinct in memory, so it picks the IDs first and loads the snapshots of those only.
        const newest = await dataAccess.client.appDeployment.findMany({
            where: {
                appId: { in: appIds },
                status: { in: ["APPLIED", "DEPLOYING", "PENDING", "BUILDING"] },
                NOT: {
                    status: { in: ["PENDING", "BUILDING"] },
                    id: { in: failedReservations.map(({ deploymentId }) => deploymentId) },
                },
            },
            orderBy: { sequence: "desc" },
            distinct: ["appId"],
            select: { id: true, appId: true },
        });
        const deployments = await dataAccess.client.appDeployment.findMany({
            where: { id: { in: newest.map(({ id }) => id) } },
        });
        return new Map(deployments.map((deployment) => [deployment.appId, deployment]));
    }

    async deploy(
        organizationId: string,
        projectId: string,
        environmentId: string,
        appIds: string[],
        origin: DeploymentOrigin,
    ) {
        const apps = await dataAccess.client.app.findMany({
            where: { id: { in: appIds }, projectId, environmentId, deletionStatus: null, project: { organizationId } },
            include: { stackMemberships: { include: { stack: true } } },
        });
        if (apps.length !== new Set(appIds).size)
            throw new ServiceException("Some of these Apps were deleted. Refresh and try again.");
        // Imported Compose Apps deploy together in dependency order; fastploy.yaml Apps each deploy on their own.
        const groups = new Set(
            apps.flatMap(({ stackMemberships }) =>
                stackMemberships
                    .filter(({ stack }) => stack.configurationMode === "IMPORTED")
                    .map(({ stackId }) => stackId),
            ),
        );
        const members = groups.size
            ? await dataAccess.client.stackMember.findMany({
                  where: { stackId: { in: [...groups] } },
                  select: { stackId: true, appId: true },
              })
            : [];
        const selected = new Set(appIds);
        const pending = await this.getPending(organizationId, environmentId, appIds);
        const changesOf = (appId: string) => pending.find((change) => change.appId === appId)?.changes ?? [];
        // Coordinate dependencies only when the user selected every member of the group.
        const coordinated = [...groups]
            .map((stackId) => ({ stackId, members: members.filter((member) => member.stackId === stackId) }))
            .filter((group) => group.members.every(({ appId }) => selected.has(appId)));
        const grouped = new Set(coordinated.flatMap((group) => group.members.map(({ appId }) => appId)));
        // Each start reports its own failure, so one App's failure stops no other.
        const [groupResults, appResults] = await Promise.all([
            mapConcurrent(coordinated, DEPLOY_CONCURRENCY, (group) =>
                this.deployStackGroup(organizationId, group.stackId, apps, group.members),
            ),
            mapConcurrent(
                apps.filter(({ id }) => !grouped.has(id)),
                DEPLOY_CONCURRENCY,
                (app) => this.deployApp(app, origin, changesOf(app.id)),
            ),
        ]);
        return [...groupResults.flat(), ...appResults];
    }

    private async deployStackGroup(
        organizationId: string,
        stackId: string,
        apps: DeployableApp[],
        members: { appId: string }[],
    ): Promise<ProjectDeploymentResult[]> {
        try {
            await stackService.createReleaseAndDeploy(organizationId, stackId);
            return apps
                .filter(({ id }) => members.some(({ appId }) => appId === id))
                .map(({ id, name }) => ({ appId: id, name }));
        } catch (error) {
            const groupApp = apps.find(({ stackMemberships }) =>
                stackMemberships.some((member) => member.stackId === stackId),
            );
            return [
                { name: groupApp?.stackMemberships[0]?.stack.name ?? "Apps from Compose", error: startError(error) },
            ];
        }
    }

    private async deployApp(
        app: DeployableApp,
        origin: DeploymentOrigin,
        changes: string[],
    ): Promise<ProjectDeploymentResult> {
        try {
            const revision = await this.keptRevision(app.id, changes);
            const deploymentId = await appService.requestDeploy(app.id, false, undefined, revision, origin);
            return { appId: app.id, name: app.name, deploymentId };
        } catch (error) {
            return { appId: app.id, name: app.name, error: startError(error) };
        }
    }
}
export default new ProjectDeploymentService();
