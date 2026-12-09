import type * as z from "zod";
import type { permissionSummaryZodModel } from "@/shared/contracts/app/me";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { isPlatformRole, type PlatformRole } from "@/shared/utils/platform-role.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";

type PermissionSummary = z.infer<typeof permissionSummaryZodModel>;

const OPERATOR_LEVEL: Record<PlatformRole, "reader" | "manager" | "owner"> = {
    platform_owner: "owner",
    platform_operator: "manager",
    platform_support: "reader",
    platform_auditor: "reader",
};

function projectPermissions(session: UserSession, projectId: string) {
    const admin = UserGroupUtils.isAdmin(session);
    return {
        read: UserGroupUtils.sessionHasReadAccessToProject(session, projectId),
        createApps: UserGroupUtils.sessionCanCreateNewAppsForProject(session, projectId),
        deleteApps: UserGroupUtils.sessionCanDeleteAppsForProject(session, projectId),
        writeApps: admin || !!UserGroupUtils.getProjectPermissionForProjectId(session, projectId)?.writeApps,
    };
}

/** The Apps whose group names them one by one; the rest follow their Project's permission. */
function appPermissions(session: UserSession): PermissionSummary["apps"] {
    if (UserGroupUtils.isAdmin(session)) return {};
    const named = (session.userGroup?.roleProjectPermissions ?? []).flatMap(
        ({ roleAppPermissions }) => roleAppPermissions,
    );
    return Object.fromEntries(
        named.map(({ appId, permission }) => [appId, permission === RolePermissionEnum.READWRITE ? "write" : "read"]),
    );
}

function operatorLevel(role: string | undefined, { banned, twoFactorEnabled }: OperatorStanding) {
    if (!isPlatformRole(role) || banned) return null;
    const level = OPERATOR_LEVEL[role];
    return twoFactorEnabled ? level : "reader";
}

type OperatorStanding = { banned: boolean; twoFactorEnabled: boolean };

/**
 * Computed with the same `UserGroupUtils` rules `authorize` uses, so the dashboard and the server cannot disagree; the
 * server stays the authority.
 */
export function permissionSummary(
    session: UserSession,
    projectIds: string[],
    standing: OperatorStanding,
): PermissionSummary {
    const admin = UserGroupUtils.isAdmin(session);
    const readable = projectIds
        .map((projectId) => [projectId, projectPermissions(session, projectId)] as const)
        .filter(([, permissions]) => permissions.read);
    return {
        can: {
            manageOrganization: admin,
            manageTeam: admin,
            manageIntegrations: admin,
            manageCompute: admin,
            manageDomains: admin,
            accessBackups: UserGroupUtils.sessionHasAccessToBackups(session),
            operator: operatorLevel(session.platformRole, standing),
        },
        projects: Object.fromEntries(readable),
        apps: appPermissions(session),
    };
}
