/** A group's permission on one App: `READ` or `READWRITE`. The row of Prisma's `RoleAppPermission`. */
type RoleAppPermission = {
    id: string;
    appId: string;
    permission: string;
    roleProjectPermissionId: string | null;
    createdAt: Date;
    updatedAt: Date;
};

export interface UserSession {
    userId: string;
    email: string;
    organizationId: string;
    organizationRole: string;
    platformRole?: string;
    userGroup?: UserGroupExtended;
}

export type UserGroupExtended = {
    name: string;
    id: string;
    createdAt: Date;
    updatedAt: Date;
    canAccessBackups: boolean;
    everyProject: boolean;
    organizationId: string;
    roleProjectPermissions: {
        projectId: string;
        project: {
            apps: {
                id: string;
                name: string;
            }[];
        };
        createApps: boolean;
        deleteApps: boolean;
        writeApps: boolean;
        readApps: boolean;
        roleAppPermissions: RoleAppPermission[];
    }[];
};
