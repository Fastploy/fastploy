import dataAccess from "@/server/adapters/db.client";
import { ForbiddenException, ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

export type KeyRole = "FULL" | "DEPLOY" | "READ";

/** Empty lists reach everything its user can. */
export type KeyScope = { role: KeyRole; projectIds: string[]; environmentIds: string[] };

export type RequesterIdentity = {
    type: "session" | "apiKey";
    session: UserSession;
    /** Never more than their user, and may reach less. */
    scope?: KeyScope;
    /** A REST API request from the fastploy CLI, which names itself in its User-Agent. */
    cli?: true;
    /** Rate limits count by it. */
    keyId?: string;
};

const ROLE_RANK: Record<KeyRole, number> = { READ: 0, DEPLOY: 1, FULL: 2 };

/** The user's own permissions are checked separately; sessions have no scope. */
export function ensureKeyScope(
    identity: RequesterIdentity,
    role: KeyRole,
    target: { projectId?: string; environmentId?: string } = {},
) {
    const scope = identity.scope;
    if (!scope) return;
    if (ROLE_RANK[scope.role] < ROLE_RANK[role])
        throw new ForbiddenException(`This API key can only ${scope.role === "READ" ? "read" : "deploy"}.`);
    if (!keyReaches(identity, { projectId: target.projectId }))
        throw new ForbiddenException("This API key is limited to other Projects.");
    if (!keyReaches(identity, target)) throw new ForbiddenException("This API key is limited to other Environments.");
}

/** Always true for sessions. */
export function keyReaches(identity: RequesterIdentity, target: { projectId?: string; environmentId?: string }) {
    const { projectIds = [], environmentIds = [] } = identity.scope ?? {};
    const reaches = (allowed: string[], id?: string) => !id || allowed.length === 0 || allowed.includes(id);
    return reaches(projectIds, target.projectId) && reaches(environmentIds, target.environmentId);
}

/** Organization-wide changes, such as creating a Project, need a key that acts as its user. */
export function ensureUnlimitedKey(identity: RequesterIdentity) {
    const scope = identity.scope;
    if (scope && (scope.role !== "FULL" || scope.projectIds.length > 0 || scope.environmentIds.length > 0))
        throw new ForbiddenException("This API key is limited; use a key without limits.");
}

type UnauthenticatedRequesterIdentity = Omit<RequesterIdentity, "session"> & { session: null };

export function ensureAuthenticated(
    identity: RequesterIdentity | UnauthenticatedRequesterIdentity | null | undefined,
): RequesterIdentity {
    if (!identity?.session) {
        throw new ServiceException("User is not authenticated.");
    }
    return identity;
}

export function ensureOrgAdmin(identity: RequesterIdentity) {
    if (!UserGroupUtils.isAdmin(identity.session)) {
        throw new ForbiddenException("You don't have access to this.");
    }
}

async function ensureInOrganization(identity: RequesterIdentity, kind: "app" | "project", id: string) {
    const { organizationId } = identity.session;
    const found =
        kind === "app"
            ? await dataAccess.client.app.findFirst({
                  where: { id, project: { organizationId } },
                  select: { id: true },
              })
            : await dataAccess.client.project.findFirst({ where: { id, organizationId }, select: { id: true } });
    if (!found) throw new ForbiddenException("You don't have access to this.");
}

function allow(allowed: boolean) {
    if (!allowed) throw new ForbiddenException("You don't have access to this.");
}

// Thin wrappers over the same `UserGroupUtils` rules `authorize` applies, with its tenancy check first: an App or
// Project of another Organization is refused, for owners and admins too.

export async function ensureReadApp(identity: RequesterIdentity, appId: string) {
    await ensureInOrganization(identity, "app", appId);
    allow(UserGroupUtils.sessionHasReadAccessForApp(identity.session, appId));
}

export async function ensureWriteApp(identity: RequesterIdentity, appId: string) {
    await ensureInOrganization(identity, "app", appId);
    allow(UserGroupUtils.sessionHasWriteAccessForApp(identity.session, appId));
}

export async function ensureReadProject(identity: RequesterIdentity, projectId: string) {
    await ensureInOrganization(identity, "project", projectId);
    allow(UserGroupUtils.sessionHasReadAccessToProject(identity.session, projectId));
}

export async function ensureCreateAppInProject(identity: RequesterIdentity, projectId: string) {
    await ensureInOrganization(identity, "project", projectId);
    allow(UserGroupUtils.sessionCanCreateNewAppsForProject(identity.session, projectId));
}

/** The Environment an App is added to, with what a new App there needs to know of it. */
export async function ensureCreateAppInEnvironment(identity: RequesterIdentity, environmentId: string) {
    const environment = await dataAccess.client.environment.findFirst({
        where: { id: environmentId, organizationId: identity.session.organizationId, deletionRequestedAt: null },
        select: { id: true, projectId: true, computeId: true, type: true },
    });
    if (!environment) throw new ServiceException("Environment not found.");
    await ensureCreateAppInProject(identity, environment.projectId);
    ensureKeyScope(identity, "FULL", { projectId: environment.projectId, environmentId: environment.id });
    return environment;
}

export async function ensureDeleteAppInProject(identity: RequesterIdentity, projectId: string) {
    await ensureInOrganization(identity, "project", projectId);
    allow(UserGroupUtils.sessionCanDeleteAppsForProject(identity.session, projectId));
}
