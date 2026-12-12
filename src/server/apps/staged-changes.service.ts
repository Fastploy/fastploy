import { ServiceException } from "@/shared/model/service.exception.model";
import type { StagedChange } from "@/shared/model/staged-change.model";
import type { ZeeliVaultSelectionFormModel } from "@/shared/model/zeeli-vault.model";
import dataAccess from "../adapters/db.client";
import { decodeAppDeploymentSnapshot } from "../deployments/app-deployment.service";
import { zeeliVaultValuesChanged } from "../deployments/app-pending-changes.utils";
import rolloutService from "../runtime/rollout.service";
import appService from "./app.service";
import appVariablesService from "./app-variables.service";
import { type Revert, type StagedEntry, stagedChanges } from "./staged-changes.utils";

const RUNNING_FIELDS = { encryptedApp: true, status: true, vaultDigest: true } as const;

/** Vault's values changed since the running Deployment read them; only a deploy brings them, so it cannot be discarded. */
const VAULT_VALUES_CHANGE: StagedEntry = {
    change: {
        key: "vault:values",
        label: "Zeeli Vault values",
        kind: "changed",
        discardable: false,
        destructive: false,
    },
};

class StagedChangesService {
    /** An App that never ran lists nothing: all of it is new. */
    async list(
        organizationId: string,
        environmentId: string,
        appIds: string[],
    ): Promise<Record<string, StagedChange[]>> {
        const entries = await this.entries(organizationId, environmentId, appIds);
        return Object.fromEntries([...entries].map(([appId, list]) => [appId, list.map(({ change }) => change)]));
    }

    /**
     * Each through the service that saves it by hand, so fastploy.yaml's guards and validation apply as they do there.
     */
    async discard(organizationId: string, appId: string, keys?: string[]) {
        const app = await dataAccess.client.app.findFirst({
            where: { id: appId, deletionStatus: null, project: { organizationId } },
            select: { environmentId: true },
        });
        if (!app) throw new ServiceException("App not found.");
        const entries = (await this.entries(organizationId, app.environmentId, [appId])).get(appId) ?? [];
        const wanted = keys && new Set(keys);
        const discardable = entries.filter(({ revert, change }) => revert && (!wanted || wanted.has(change.key)));
        const found = new Set(discardable.map(({ change }) => change.key));
        const missing = keys?.filter((key) => !found.has(key)) ?? [];
        if (missing.length)
            throw new ServiceException(
                `Can't discard ${missing.join(", ")}: it was deployed or discarded since, or can't be put back here.`,
            );
        await this.apply(
            appId,
            discardable.flatMap(({ revert }) => (revert ? [revert] : [])),
        );
        return (await this.list(organizationId, app.environmentId, [appId]))[appId] ?? [];
    }

    private async entries(organizationId: string, environmentId: string, appIds: string[]) {
        const owned = await dataAccess.client.app.findMany({
            where: { id: { in: appIds }, environmentId, deletionStatus: null, project: { organizationId } },
            select: { id: true, vaultDigest: true },
        });
        const ids = owned.map(({ id }) => id);
        if (ids.length === 0) return new Map<string, StagedEntry[]>();
        const [current, runningById] = await Promise.all([
            appService.getSnapshotsForEnvironment(environmentId, ids),
            this.running(ids),
        ]);
        const digests = new Map(owned.map(({ id, vaultDigest }) => [id, vaultDigest]));
        return new Map(
            current.map((app) => {
                const running = runningById.get(app.id);
                if (!running?.snapshot) return [app.id, []];
                const entries = stagedChanges(app, running.snapshot);
                if (zeeliVaultValuesChanged(digests.get(app.id) ?? null, running.deployment))
                    entries.push(VAULT_VALUES_CHANGE);
                return [app.id, entries];
            }),
        );
    }

    /**
     * Its rollouts say which Deployment that is, even when a newer request superseded it in the records and then failed
     * before it rolled out.
     */
    private async running(appIds: string[]) {
        const rollouts = await rolloutService.runningRollouts(appIds);
        const running = await Promise.all(
            appIds.map(async (appId) => {
                const deployment =
                    (await this.templateDeployment(appId, rollouts.get(appId)?.deploymentId)) ??
                    (await this.newestRolledOut(appId));
                const snapshot = deployment?.encryptedApp
                    ? decodeAppDeploymentSnapshot(deployment.encryptedApp)
                    : undefined;
                return [appId, { deployment, snapshot }] as const;
            }),
        );
        return new Map(running);
    }

    private async templateDeployment(appId: string, id: string | undefined) {
        if (!id) return null;
        return dataAccess.client.appDeployment.findFirst({
            where: { id, appId, errorMessage: null },
            select: RUNNING_FIELDS,
        });
    }

    private async newestRolledOut(appId: string) {
        return dataAccess.client.appDeployment.findFirst({
            where: { appId, status: { in: ["APPLIED", "DEPLOYING"] }, errorMessage: null },
            orderBy: { sequence: "desc" },
            select: RUNNING_FIELDS,
        });
    }

    private async apply(appId: string, reverts: Revert[]) {
        const settings = Object.assign(
            {},
            ...reverts.flatMap((revert) => (revert.kind === "settings" ? [revert.values] : [])),
        );
        const variables = Object.fromEntries(
            reverts.flatMap((revert) => (revert.kind === "variable" ? [[revert.name, revert.value]] : [])),
        );
        if (Object.keys(settings).length) await appService.save({ id: appId, ...settings });
        if (Object.keys(variables).length) await appVariablesService.setValues(appId, variables);
        for (const revert of reverts) {
            // Every write takes the same App's lock, so they run one after another anyway.
            await this.applyOne(appId, revert);
        }
    }

    private async applyOne(appId: string, revert: Revert) {
        switch (revert.kind) {
            case "settings":
            case "variable":
                return;
            case "vault": {
                const { vaultSelection, vaultKeys } = revert;
                return appVariablesService.saveVaultSelection(appId, {
                    vaultSelection,
                    vaultKeys,
                } as ZeeliVaultSelectionFormModel);
            }
            case "addPort":
                return appService.savePort({ appId, port: revert.port, protocol: revert.protocol });
            case "deletePort":
                return appService.deletePortById(revert.id);
            case "deleteVolume":
                return appService.deleteVolumeById(revert.id);
            case "saveFileMount": {
                const { id, containerMountPath, content } = revert;
                return appService.saveFileMount({ id, appId, containerMountPath, content });
            }
            case "deleteFileMount":
                return appService.deleteFileMountById(revert.id);
        }
    }
}

const stagedChangesService = new StagedChangesService();
export default stagedChangesService;
