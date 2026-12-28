import dataAccess from "@/server/adapters/db.client";
import { requireCurrentOperator } from "@/server/platform/operator-access.utils";
import {
    ensureKeyScope,
    ensureUnlimitedKey,
    type KeyRole,
    keyReaches,
    type RequesterIdentity,
} from "@/server/utils/shared-authorization.utils";
import type { Access, ResourceKind } from "@/shared/api/contract";
import { ApiNotFoundException, ForbiddenException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { canManagePlatform, canManagePlatformTeam, isPlatformRole } from "@/shared/utils/platform-role.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import type { Subject } from "./resolvers";

const DENIED = "You don't have access to this.";

function allow(allowed: boolean, message = DENIED) {
    if (!allowed) throw new ForbiddenException(message);
}

const KEY_ROLE: Record<string, KeyRole> = {
    read: "READ",
    deploy: "DEPLOY",
    write: "FULL",
    create: "FULL",
    delete: "FULL",
    createApp: "FULL",
    deleteApp: "FULL",
};

type Rule = (identity: RequesterIdentity, level: string, subject: Subject) => void;

type Reads = (session: UserSession, subject: Subject) => boolean;

const appReads: Reads = (session, { appId = "" }) => UserGroupUtils.sessionHasReadAccessForApp(session, appId);
const projectReads: Reads = (session, { projectId = "" }) =>
    UserGroupUtils.sessionHasReadAccessToProject(session, projectId);
const wholeProjectReads: Reads = (session, { projectId = "" }) =>
    UserGroupUtils.sessionCanReadWholeProject(session, projectId);
const adminReads: Reads = (session) => UserGroupUtils.isAdmin(session);
const createsApps: Reads = (session, { projectId = "" }) =>
    UserGroupUtils.sessionCanCreateNewAppsForProject(session, projectId);
const backupReads: Reads = (session, subject) =>
    UserGroupUtils.sessionHasAccessToBackups(session) && (subject.appId ? appReads : adminReads)(session, subject);

/** One who may not see a resource is answered 404, as for another Organization's, so a refusal never says it exists. */
const READS: Record<ResourceKind, Reads> = {
    app: appReads,
    deployment: appReads,
    run: appReads,
    cronJob: appReads,
    appPort: appReads,
    appPublicPort: appReads,
    basicAuth: appReads,
    build: appReads,
    appDomain: appReads,
    volume: appReads,
    restorePoint: appReads,
    returnedVolume: appReads,
    project: projectReads,
    environment: wholeProjectReads,
    stack: wholeProjectReads,
    stackDeployment: wholeProjectReads,
    plan: wholeProjectReads,
    variableRequest: (session, subject) => (subject.appId ? appReads : wholeProjectReads)(session, subject),
    alert: (session, subject) => (subject.appId ? appReads : adminReads)(session, subject),
    compute: adminReads,
    server: adminReads,
    domain: adminReads,
    notificationWebhook: adminReads,
    gitConnection: adminReads,
    registryConnection: adminReads,
    storageConnection: adminReads,
    member: adminReads,
    userGroup: adminReads,
    invitation: adminReads,
    backupPolicy: backupReads,
    recoveryPoint: backupReads,
    restoreRun: backupReads,
    backupRun: backupReads,
    backupVerification: backupReads,
    restApiKey: () => true,
};

function appAllows(session: UserSession, level: string, subject: Subject) {
    const { appId = "", projectId = "" } = subject;
    if (level === "read") return UserGroupUtils.sessionHasReadAccessForApp(session, appId);
    if (level === "create") return UserGroupUtils.sessionCanCreateNewAppsForProject(session, projectId);
    if (level === "delete") return UserGroupUtils.sessionCanDeleteAppsForProject(session, projectId);
    return UserGroupUtils.sessionHasWriteAccessForApp(session, appId);
}

const appRule: Rule = (identity, level, subject) => {
    allow(appAllows(identity.session, level, subject));
    ensureKeyScope(identity, KEY_ROLE[level] ?? "FULL", subject);
};

const projectRule: Rule = (identity, level, subject) => {
    const { session } = identity;
    if (level === "delete") {
        allow(UserGroupUtils.isAdmin(session));
        ensureUnlimitedKey(identity);
        return;
    }
    const allowed: Record<string, boolean> = {
        read: projectReads(session, subject),
        createApp: createsApps(session, subject),
        deleteApp: UserGroupUtils.sessionCanDeleteAppsForProject(session, subject.projectId ?? ""),
    };
    allow(allowed[level] === true);
    ensureKeyScope(identity, KEY_ROLE[level] ?? "FULL", { projectId: subject.projectId });
};

const environmentRule: Rule = (identity, level, subject) => {
    allow((level === "read" ? wholeProjectReads : adminReads)(identity.session, subject));
    ensureKeyScope(identity, KEY_ROLE[level] ?? "FULL", subject);
};

const stackRule: Rule = (identity, level, subject) => {
    const { session } = identity;
    const deletes =
        level !== "delete" || UserGroupUtils.sessionCanDeleteAppsForProject(session, subject.projectId ?? "");
    allow((level === "read" ? wholeProjectReads : createsApps)(session, subject) && deletes);
    ensureKeyScope(identity, KEY_ROLE[level] ?? "FULL", subject);
};

/** Applying a plan takes only `deploy`; deleting the services it names, with their data, takes what deleting an App does. */
export function authorizeServiceDeletion(identity: RequesterIdentity, subject: Subject, services: string[]) {
    if (!services.length) return;
    const names = services.join(", ");
    allow(
        UserGroupUtils.sessionCanDeleteAppsForProject(identity.session, subject.projectId ?? ""),
        `You may not delete ${names}: your group does not delete Apps in this Project. Nothing was applied.`,
    );
    allow(
        !identity.scope || identity.scope.role === "FULL",
        `Deleting ${names} needs an API key with full access. Nothing was applied.`,
    );
}

const variableRequestRule: Rule = (identity, level, subject) => {
    const reads = level === "read";
    const { session } = identity;
    if (subject.appId) allow(appAllows(session, reads ? "read" : "write", subject));
    else allow((reads ? wholeProjectReads : adminReads)(session, subject));
    ensureKeyScope(identity, reads ? "READ" : "DEPLOY", subject);
};

const adminRule: Rule = (identity) => {
    allow(UserGroupUtils.isAdmin(identity.session));
    ensureUnlimitedKey(identity);
};

const alertRule: Rule = (identity, level, subject) => (subject.appId ? appRule : adminRule)(identity, level, subject);

const backupsRule: Rule = (identity, level, subject) => {
    allow(UserGroupUtils.sessionHasAccessToBackups(identity.session), "You don't have access to Backups.");
    (subject.appId ? appRule : adminRule)(identity, level, subject);
};

const ownRule: Rule = () => undefined;

const RULES: Record<ResourceKind, Rule> = {
    app: appRule,
    deployment: appRule,
    run: appRule,
    cronJob: appRule,
    appPort: appRule,
    appPublicPort: appRule,
    basicAuth: appRule,
    build: appRule,
    appDomain: appRule,
    volume: appRule,
    restorePoint: appRule,
    returnedVolume: appRule,
    project: projectRule,
    environment: environmentRule,
    stack: stackRule,
    stackDeployment: stackRule,
    plan: stackRule,
    variableRequest: variableRequestRule,
    alert: alertRule,
    compute: adminRule,
    server: adminRule,
    domain: adminRule,
    notificationWebhook: adminRule,
    gitConnection: adminRule,
    registryConnection: adminRule,
    storageConnection: adminRule,
    member: adminRule,
    userGroup: adminRule,
    invitation: adminRule,
    backupPolicy: backupsRule,
    recoveryPoint: backupsRule,
    restoreRun: backupsRule,
    backupRun: backupsRule,
    backupVerification: backupsRule,
    restApiKey: ownRule,
};

type PlatformLevel = "reader" | "manager" | "owner";

const PLATFORM_PERMISSION = {
    manager: canManagePlatform,
    owner: canManagePlatformTeam,
} as const;

/**
 * Re-read on every request: a reader must still hold a platform role and not be suspended or deleted; a manager or
 * owner must still have two-factor on.
 */
async function authorizeOperator(identity: RequesterIdentity, level: PlatformLevel) {
    allow(identity.type === "session" && isPlatformRole(identity.session.platformRole));
    await dataAccess.client.$transaction((transaction) => requireOperator(transaction, identity.session.userId, level));
}

export async function requireOperator(
    transaction: Parameters<typeof requireCurrentOperator>[0],
    userId: string,
    level: PlatformLevel,
) {
    const message = "Your platform access changed. Sign in again.";
    if (level !== "reader") {
        await requireCurrentOperator(transaction, { userId }, PLATFORM_PERMISSION[level], message).catch(() => {
            throw new ForbiddenException(message);
        });
        return;
    }
    const actor = await transaction.user.findUnique({
        where: { id: userId },
        select: { role: true, banned: true, deletedAt: true },
    });
    allow(!!actor && !actor.banned && !actor.deletedAt && isPlatformRole(actor.role), message);
}

/** A REST API key reaches no more than its person, and `organization` requirements need a key without limits. */
export async function authorize(identity: RequesterIdentity | null, access: Access, subject: Subject = {}) {
    if (access.kind === "public" || access.kind === "inHandler") return;
    if (!identity) throw new ForbiddenException(DENIED);
    const { session } = identity;
    switch (access.kind) {
        case "signedIn":
            return;
        case "organization":
            allow(access.role === "owner" ? session.organizationRole === "owner" : UserGroupUtils.isAdmin(session));
            ensureUnlimitedKey(identity);
            return;
        case "resource":
            if (!READS[access.resource](session, subject) || !keyReaches(identity, subject))
                throw new ApiNotFoundException();
            RULES[access.resource](identity, access.level, subject);
            return;
        case "backups":
            allow(UserGroupUtils.sessionHasAccessToBackups(session), "You don't have access to Backups.");
            ensureUnlimitedKey(identity);
            return;
        case "platform":
            await authorizeOperator(identity, access.level);
            return;
    }
}
