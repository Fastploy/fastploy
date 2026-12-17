import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import type { UserGroupExtended, UserSession } from "@/shared/model/sim-session.model";
import { required } from "@/shared/utils/required.utils";
import { UserGroupUtils } from "@/shared/utils/role.utils";

describe("UserGroupUtils", () => {
    let adminSession: UserSession;
    let regularSession: UserSession;

    const projectId = "project-123";

    const makeGroup = (name: string): UserGroupExtended => ({
        id: `group-${name}`,
        name,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        canAccessBackups: false,
        everyProject: false,
        organizationId: "org-1",
        roleProjectPermissions: [],
    });

    const makeProjectPermission = (
        readApps: boolean,
        roleAppPermissions: UserGroupExtended["roleProjectPermissions"][number]["roleAppPermissions"],
    ): UserGroupExtended["roleProjectPermissions"][number] => ({
        projectId,
        project: { apps: [] },
        createApps: false,
        deleteApps: false,
        writeApps: false,
        readApps,
        roleAppPermissions,
    });

    beforeEach(() => {
        adminSession = {
            userId: "admin-1",
            email: "admin@example.com",
            organizationId: "org-1",
            organizationRole: "owner",
            platformRole: undefined,
            userGroup: undefined,
        };

        regularSession = {
            userId: "user-1",
            email: "user@example.com",
            organizationId: "org-1",
            organizationRole: "member",
            platformRole: undefined,
            userGroup: makeGroup("User"),
        };
    });

    test("lists the Apps a person may read, and none for an owner, who reads them all", () => {
        const readable = {
            ...makeProjectPermission(true, []),
            project: {
                apps: [
                    { id: "a-1", name: "web" },
                    { id: "a-2", name: "api" },
                ],
            },
        };
        const perApp = {
            ...makeProjectPermission(false, [
                {
                    id: "permission-b",
                    appId: "b-1",
                    permission: RolePermissionEnum.READ,
                    roleProjectPermissionId: null,
                    createdAt: new Date(0),
                    updatedAt: new Date(0),
                },
            ]),
            projectId: "project-456",
            project: {
                apps: [
                    { id: "b-1", name: "db" },
                    { id: "b-2", name: "cache" },
                ],
            },
        };
        const group = { ...makeGroup("User"), roleProjectPermissions: [readable, perApp] };
        expect(UserGroupUtils.readableAppIds({ ...regularSession, userGroup: group })).toEqual(["a-1", "a-2", "b-1"]);
        expect(UserGroupUtils.readableAppIds({ ...regularSession, userGroup: undefined })).toEqual([]);
        expect(UserGroupUtils.readableAppIds(adminSession)).toBeUndefined();
    });

    test("owners and admins are admins by their role, without a group", () => {
        expect(UserGroupUtils.isAdmin(adminSession)).toBe(true);
        expect(UserGroupUtils.isAdmin({ ...regularSession, organizationRole: "admin", userGroup: undefined })).toBe(
            true,
        );
    });

    test("a member is no admin, even in a group named admin", () => {
        expect(UserGroupUtils.isAdmin({ ...regularSession, userGroup: makeGroup("admin") })).toBe(false);
    });

    test("should return true if user is admin", () => {
        const result = UserGroupUtils.sessionHasReadAccessToProject(adminSession, projectId);
        expect(result).toBe(true);
    });

    test("should return false if non-admin user has no project permission", () => {
        const result = UserGroupUtils.sessionHasReadAccessToProject(regularSession, projectId);
        expect(result).toBe(false);
    });

    test("should return true if non-admin user has project permission with non-empty roleAppPermissions", () => {
        required(regularSession.userGroup).roleProjectPermissions = [
            makeProjectPermission(false, [
                {
                    id: "permission-1",
                    appId: "app1",
                    permission: RolePermissionEnum.READ,
                    roleProjectPermissionId: null,
                    createdAt: new Date(0),
                    updatedAt: new Date(0),
                },
            ]),
        ];

        const result = UserGroupUtils.sessionHasReadAccessToProject(regularSession, projectId);
        expect(result).toBe(true);
    });

    test("should return true if non-admin user has project permission with empty roleAppPermissions and readApps true", () => {
        required(regularSession.userGroup).roleProjectPermissions = [makeProjectPermission(true, [])];

        const result = UserGroupUtils.sessionHasReadAccessToProject(regularSession, projectId);
        expect(result).toBe(true);
    });

    test("should return false if non-admin user has project permission with empty roleAppPermissions and readApps false", () => {
        required(regularSession.userGroup).roleProjectPermissions = [makeProjectPermission(false, [])];

        const result = UserGroupUtils.sessionHasReadAccessToProject(regularSession, projectId);
        expect(result).toBe(false);
    });
});
