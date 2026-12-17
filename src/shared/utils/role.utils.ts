import { organizationAdminRoles, RolePermissionEnum } from "@/shared/model/role-extended.model";
import type { UserSession } from "@/shared/model/sim-session.model";
export const UserGroupUtils = {
    sessionCanReadWholeProject(session: UserSession, projectId: string) {
        if (UserGroupUtils.isAdmin(session)) return true;
        const permission = UserGroupUtils.getProjectPermissionForProjectId(session, projectId);
        return (
            !!permission && permission.roleAppPermissions.length === 0 && (permission.readApps || permission.writeApps)
        );
    },
    sessionHasReadAccessToProject(session: UserSession, projectId: string) {
        if (UserGroupUtils.isAdmin(session)) {
            return true;
        }
        const projectPermission = UserGroupUtils.getProjectPermissionForProjectId(session, projectId);
        if (!projectPermission) {
            return false;
        }
        if (projectPermission.roleAppPermissions.length > 0) {
            return true;
        }
        return projectPermission.readApps;
    },
    getProjectPermissionForProjectId(session: UserSession, projectId: string) {
        return session.userGroup?.roleProjectPermissions?.find(
            (projectPermission) => projectPermission.projectId === projectId,
        );
    },
    getProjectPermissionForAppId(session: UserSession, appId: string) {
        return session.userGroup?.roleProjectPermissions?.find((projectPermission) => {
            return projectPermission.project?.apps?.some((app) => app.id === appId);
        });
    },
    getRolePermissionForApp(session: UserSession, appId: string): RolePermissionEnum | null {
        if (UserGroupUtils.isAdmin(session)) {
            return RolePermissionEnum.READWRITE;
        }
        const projectPermission = UserGroupUtils.getProjectPermissionForAppId(session, appId);
        if (!projectPermission) {
            return null;
        }
        if (projectPermission?.roleAppPermissions.length > 0) {
            return (projectPermission.roleAppPermissions.find((app) => app.appId === appId)?.permission ??
                null) as RolePermissionEnum | null;
        }
        // Without per-App permissions, the Project permission decides.
        if (projectPermission.writeApps) {
            return RolePermissionEnum.READWRITE;
        }
        if (projectPermission.readApps) {
            return RolePermissionEnum.READ;
        }
        return null;
    },
    sessionHasAccessToBackups(session: UserSession) {
        if (UserGroupUtils.isAdmin(session)) {
            return true;
        }
        return !!session.userGroup?.canAccessBackups;
    },
    sessionCanCreateNewAppsForProject(session: UserSession, projectId: string) {
        return (
            UserGroupUtils.isAdmin(session) ||
            !!UserGroupUtils.getProjectPermissionForProjectId(session, projectId)?.createApps
        );
    },
    sessionCanDeleteAppsForProject(session: UserSession, projectId: string) {
        return (
            UserGroupUtils.isAdmin(session) ||
            !!UserGroupUtils.getProjectPermissionForProjectId(session, projectId)?.deleteApps
        );
    },
    sessionIsReadOnlyForApp(session: UserSession, appId: string) {
        if (UserGroupUtils.isAdmin(session)) {
            return false;
        }
        const rolePermission = UserGroupUtils.getRolePermissionForApp(session, appId);
        const roleHasReadAccessForApp = rolePermission === RolePermissionEnum.READ;
        const roleHasWriteAccessForApp = rolePermission === RolePermissionEnum.READWRITE;
        return !!roleHasReadAccessForApp && !roleHasWriteAccessForApp;
    },
    sessionHasReadAccessForApp(session: UserSession, appId: string) {
        if (UserGroupUtils.isAdmin(session)) {
            return true;
        }
        const rolePermission = UserGroupUtils.getRolePermissionForApp(session, appId);
        const roleHasReadAccessForApp =
            rolePermission === RolePermissionEnum.READ || rolePermission === RolePermissionEnum.READWRITE;
        return !!roleHasReadAccessForApp;
    },
    sessionHasWriteAccessForApp(session: UserSession, appId: string) {
        if (UserGroupUtils.isAdmin(session)) {
            return true;
        }
        const rolePermission = UserGroupUtils.getRolePermissionForApp(session, appId);
        const roleHasReadAccessForApp = rolePermission === RolePermissionEnum.READWRITE;
        return roleHasReadAccessForApp;
    },
    /** The Apps this person may read, or undefined for an owner or admin, who may read every App. */
    readableAppIds(session: UserSession): string[] | undefined {
        if (UserGroupUtils.isAdmin(session)) return undefined;
        const apps = (session.userGroup?.roleProjectPermissions ?? []).flatMap(({ project }) => project?.apps ?? []);
        return apps.map(({ id }) => id).filter((id) => UserGroupUtils.sessionHasReadAccessForApp(session, id));
    },
    /** Owners and admins may do everything in their Organization; their group, if any, adds nothing. */
    isAdmin(session: UserSession) {
        return organizationAdminRoles.includes(session.organizationRole);
    },
};
