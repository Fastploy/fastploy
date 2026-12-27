import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { NEW_APP_CHANGE } from "@/shared/model/deployment-info.model";
import { ZEELI_VAULT_PENDING_CHANGE } from "@/shared/model/zeeli-vault.model";
import { isBuildVariable } from "@/shared/utils/build-variables.utils";
import { isGitSource } from "@/shared/utils/git-source.utils";
import { buildVariablesOf, deliveredVariables } from "./deployment-variables.utils";

/**
 * A value as a deploy reads it: an object's keys in any order, as a variable deleted and added again moves to the
 * end, and an empty text as not set, as a cleared field saves either.
 */
export function configurationText(value: unknown) {
    return JSON.stringify(value ?? null, (_key, item: unknown) => {
        if (item === "") return null;
        if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
        return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1)));
    });
}

/** Excludes identity, mutable status and live networking. */
export function appPendingChanges(current: AppExecutionModel, previous?: AppExecutionModel): string[] {
    if (!previous) return [NEW_APP_CHANGE];
    const groups = (app: AppExecutionModel) => ({
        Source: [
            app.sourceType,
            app.containerImageSource,
            app.gitUrl,
            app.gitBranch,
            app.githubRepositoryId,
            app.githubAppInstallationId,
            app.gitConnectionId,
            app.containerRegistryConnectionId,
            app.buildMethod,
            app.dockerfilePath,
            app.dockerBuildContext,
            app.dockerBuildTarget,
            app.dockerBuildArgs,
            app.rootDirectory,
        ],
        // What the variables' reference variables read, such as ${{db.DATABASE_URL}}, and only that of each service.
        Variables: [
            app.variables,
            app.environment.sharedVariables ?? {},
            app.environment.serviceVariables ?? {},
            app.buildVariableNames,
        ],
        [ZEELI_VAULT_PENDING_CHANGE]: [app.vaultSelection, app.vaultKeys],
        Scale: [
            app.replicas,
            app.cpuLimit,
            app.cpuReservation,
            app.memoryLimit,
            app.memoryReservation,
            app.autoscalingEnabled,
            app.autoscalingMinReplicas,
            app.autoscalingMaxReplicas,
            app.autoscalingCpuUtilization,
            app.availabilityMode,
        ],
        Container: [
            app.appType,
            app.entrypoint,
            app.startCommand,
            app.preDeployCommand,
            app.preDeployBackup,
            app.securityContextRunAsUser,
            app.securityContextRunAsGroup,
            app.securityContextFsGroup,
            app.securityContextPrivileged,
            app.stopSignal,
            app.stopGracePeriodSeconds,
        ],
        "Health Checks": [
            app.healthCheckCommand,
            app.healthChechHttpGetPath,
            app.healthCheckHttpScheme,
            app.healthCheckHttpHeadersJson,
            app.healthCheckHttpPort,
            app.healthCheckTcpPort,
            app.healthCheckPeriodSeconds,
            app.healthCheckTimeoutSeconds,
            app.healthCheckFailureThreshold,
            app.healthCheckStartPeriodSeconds,
            app.healthCheckStartIntervalSeconds,
        ],
        // A size applies when saved.
        Storage: app.appVolumes
            .map(({ id, containerMountPath, readOnly, sharedVolumeId, sharedAccess }) => ({
                id,
                containerMountPath,
                readOnly,
                sharedVolumeId,
                sharedAccess,
            }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        Files: app.appFileMounts
            .map(({ id, content, containerMountPath }) => ({ id, content, containerMountPath }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        // Hostnames, public access, protection, traffic rules and TCP/UDP ports apply when saved; ports on deploy.
        Networking: [app.appPorts.map(({ port, protocol }) => `${port}/${protocol}`).sort()],
    });
    const before = groups(previous);
    return Object.entries(groups(current)).flatMap(([name, value]) => {
        const old = Object.entries(before).find(([key]) => key === name)?.[1];
        return configurationText(value) === configurationText(old) ? [] : [name];
    });
}

function buildInputs(app: AppExecutionModel) {
    return JSON.stringify([
        [...app.buildVariableNames].sort(),
        Object.entries(buildVariablesOf(app, deliveredVariables(app).variables)).sort(([a], [b]) => (a < b ? -1 : 1)),
    ]);
}

/**
 * Whether the App's build may read Zeeli Vault values: a marked name no App variable sets, or a selected Vault key
 * the build reads. ponytail: Vault's key names are not known here, so an automatic name such as VITE_API that only
 * Vault sets, with every key selected, is missed; reading the names would cost a Vault request per page.
 */
function buildMayReadVault({ buildVariableNames, variables, vaultSelection, vaultKeys }: AppExecutionModel) {
    const fromVault = (name: string) => !Object.hasOwn(variables, name);
    if (buildVariableNames.some(fromVault)) return true;
    return (
        vaultSelection === "SELECTED" &&
        vaultKeys.some((key) => fromVault(key) && isBuildVariable(key, buildVariableNames))
    );
}

/** The App's own variables whose value, with its references read, a deploy would change, new ones included. */
export function changedVariableNames(current: AppExecutionModel, previous?: AppExecutionModel): string[] {
    if (!previous) return [];
    const now = deliveredVariables(current).variables;
    const before = deliveredVariables(previous).variables;
    return Object.keys(current.variables ?? {}).filter((name) => now[name] !== before[name]);
}

/** A change only the running App reads deploys its image again. */
export function pendingChangesNeedBuild(changes: string[], current: AppExecutionModel, previous?: AppExecutionModel) {
    if (current.appType !== "APP" || !isGitSource(current.sourceType)) return false;
    if (!previous || changes.includes("Source")) return true;
    if (buildInputs(current) !== buildInputs(previous)) return true;
    return changes.includes(ZEELI_VAULT_PENDING_CHANGE) && buildMayReadVault(current);
}

/**
 * `currentDigest` is the keyed hash change polling stored. A Deployment still queued or building reads the current
 * values when it rolls out, so only one applied or rolling out can be behind.
 */
export function zeeliVaultValuesChanged(
    currentDigest: string | null,
    deployment?: { status: string; vaultDigest: string | null } | null,
) {
    return (
        currentDigest !== null &&
        (deployment?.status === "APPLIED" || deployment?.status === "DEPLOYING") &&
        deployment.vaultDigest !== currentDigest
    );
}
