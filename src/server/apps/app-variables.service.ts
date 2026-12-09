import { createHash } from "node:crypto";
import type { AppVariablesFormModel, AppVariablesViewModel } from "@/shared/model/env-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { ZeeliVaultSelectionFormModel } from "@/shared/model/zeeli-vault.model";
import { normalizeBuildVariableNames } from "@/shared/utils/build-variables.utils";
import { databaseConnection } from "@/shared/utils/reference-variable.utils";
import dataAccess from "../adapters/db.client";
import appDeploymentService from "../deployments/app-deployment.service";
import { type EnvVariables, EnvVarUtils } from "../utils/env-var.utils";
import { liveChanges } from "../utils/live-changes.utils";
import appSourceOwnershipService, { type WriteSource } from "./app-source-ownership.service";

type AppVariableSet = "app" | "preview";

/** Without revealing them. */
function revisionOf(encryptedVariables: string | null) {
    return createHash("sha256")
        .update(encryptedVariables ?? "")
        .digest("base64url");
}

function toView(encrypted: string | null, editable: boolean): AppVariablesViewModel {
    const variables = EnvVarUtils.decrypt(encrypted);
    const names = Object.keys(variables);
    if (!editable) return { names };
    return { names, form: { variables: EnvVarUtils.serialize(variables), revision: revisionOf(encrypted) } };
}

function changedNames(current: EnvVariables, next: EnvVariables): string[] {
    return [...new Set([...Object.keys(current), ...Object.keys(next)])].filter((name) => current[name] !== next[name]);
}

const storedSets = {
    encryptedVariables: true,
    encryptedPreviewVariables: true,
    previewSourceApp: { select: { encryptedPreviewVariables: true } },
} as const;

class AppVariablesService {
    /** A preview has no variables of its own: both sets show its App's Preview variable names, read-only. */
    async getViews(appId: string, editable: boolean): Promise<Record<AppVariableSet, AppVariablesViewModel>> {
        const stored = await dataAccess.client.app.findUniqueOrThrow({ where: { id: appId }, select: storedSets });
        if (stored.previewSourceApp) {
            const view = { names: Object.keys(EnvVarUtils.decrypt(stored.previewSourceApp.encryptedPreviewVariables)) };
            return { app: view, preview: view };
        }
        return {
            app: toView(stored.encryptedVariables, editable),
            preview: toView(stored.encryptedPreviewVariables, editable),
        };
    }

    /** Refuses a form loaded before they last changed, so a stale tab cannot undo someone else's save. */
    async save(
        appId: string,
        form: AppVariablesFormModel,
        set: AppVariableSet = "app",
    ): Promise<AppVariablesFormModel> {
        const variables = EnvVarUtils.parse(form.variables);
        const written = await this.write(appId, set, (current) => {
            if (revisionOf(current) !== form.revision)
                throw new ServiceException(
                    "These variables changed since you opened them. Reload the page and apply your edits again.",
                );
            return variables;
        });
        return { variables: EnvVarUtils.serialize(written.variables), revision: revisionOf(written.encrypted) };
    }

    async setValues(
        appId: string,
        changes: Record<string, string | null>,
        set: AppVariableSet = "app",
        source?: WriteSource,
    ): Promise<string[]> {
        const written = await this.write(
            appId,
            set,
            (current) => EnvVarUtils.withChanges(EnvVarUtils.decrypt(current), changes),
            source,
        );
        return Object.keys(written.variables);
    }

    /** A variable that already holds the reference is kept as it is. */
    async connectToDatabase(appId: string, database: { id: string; name: string; appType: string }): Promise<string> {
        let name = "";
        await this.write(appId, "app", (current) => {
            const variables = EnvVarUtils.decrypt(current);
            const connection = databaseConnection(database, variables);
            name = connection.name;
            return connection.existing ? variables : { ...variables, [connection.name]: connection.value };
        });
        return name;
    }

    /** An Environment Preview takes the file's `env` value over the Preview variable. */
    private async write(
        appId: string,
        set: AppVariableSet,
        next: (current: string | null) => EnvVariables,
        source?: WriteSource,
    ) {
        let projectId: string | undefined;
        try {
            return await dataAccess.client.$transaction(
                (tx) =>
                    appDeploymentService.withMutableApp(
                        appId,
                        async () => {
                            const stored = await tx.app.findUniqueOrThrow({
                                where: { id: appId },
                                select: { ...storedSets, projectId: true },
                            });
                            projectId = stored.projectId;
                            if (stored.previewSourceApp)
                                throw new ServiceException(
                                    "A preview deploys with its App's Preview variables. Change them in the App's settings.",
                                );
                            const current =
                                set === "app" ? stored.encryptedVariables : stored.encryptedPreviewVariables;
                            const variables = next(current);
                            await appSourceOwnershipService.assertUnmanaged(
                                tx,
                                appId,
                                changedNames(EnvVarUtils.decrypt(current), variables).map((name) => `env.${name}`),
                                source,
                            );
                            const encrypted = EnvVarUtils.encrypt(variables);
                            await tx.app.update({
                                where: { id: appId },
                                data:
                                    set === "app"
                                        ? { encryptedVariables: encrypted }
                                        : { encryptedPreviewVariables: encrypted },
                            });
                            return { variables, encrypted };
                        },
                        tx,
                    ),
                { timeout: 60_000 },
            );
        } finally {
            liveChanges.publish({ topic: "app", id: appId, projectId });
        }
    }

    /**
     * Change polling hashes the values the new choice reads within a minute, so the stored hash of the old choice is
     * dropped.
     */
    async saveVaultSelection(appId: string, { vaultSelection, vaultKeys }: ZeeliVaultSelectionFormModel) {
        const keys = vaultSelection === "SELECTED" ? [...new Set(vaultKeys)].sort() : [];
        let projectId: string | undefined;
        try {
            await appSourceOwnershipService.assertEditable(dataAccess.client, appId, {
                vaultSelection,
                vaultKeys: keys,
            });
            ({ projectId } = await appDeploymentService.withMutableApp(appId, () =>
                dataAccess.client.app.update({
                    where: { id: appId },
                    data: { vaultSelection, vaultKeys: keys, vaultDigest: null, vaultDigestVersion: null },
                    select: { projectId: true },
                }),
            ));
            return { vaultSelection, vaultKeys: keys };
        } finally {
            liveChanges.publish({ topic: "app", id: appId, projectId });
        }
    }

    async saveBuildVariableNames(appId: string, names: string[]): Promise<string[]> {
        return this.writeBuildVariableNames(appId, () => names);
    }

    async markBuildVariables(appId: string, changes: Record<string, boolean>): Promise<string[]> {
        return this.writeBuildVariableNames(appId, (current) => [
            ...current.filter((name) => changes[name] !== false),
            ...Object.keys(changes).filter((name) => changes[name]),
        ]);
    }

    private async writeBuildVariableNames(appId: string, next: (current: string[]) => string[]) {
        let projectId: string | undefined;
        try {
            return await appDeploymentService.withMutableApp(appId, async () => {
                const stored = await dataAccess.client.app.findUniqueOrThrow({
                    where: { id: appId },
                    select: { buildVariableNames: true, projectId: true },
                });
                projectId = stored.projectId;
                const buildVariableNames = normalizeBuildVariableNames(next(stored.buildVariableNames));
                await appSourceOwnershipService.assertEditable(dataAccess.client, appId, { buildVariableNames });
                await dataAccess.client.app.update({ where: { id: appId }, data: { buildVariableNames } });
                return buildVariableNames;
            });
        } finally {
            liveChanges.publish({ topic: "app", id: appId, projectId });
        }
    }

    /** For analysis that stays on the server. */
    async getForApps(appIds: string[]): Promise<Map<string, EnvVariables>> {
        const apps = await dataAccess.client.app.findMany({
            where: { id: { in: appIds } },
            select: { id: true, encryptedVariables: true },
        });
        return new Map(apps.map(({ id, encryptedVariables }) => [id, EnvVarUtils.decrypt(encryptedVariables)]));
    }
}

const appVariablesService = new AppVariablesService();
export default appVariablesService;
