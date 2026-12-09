import type { UserGroupExtended, UserSession } from "@/shared/model/sim-session.model";
import { permissionSummary } from "./permission-summary.utils";

const projectPermission = (projectId: string, patch: object = {}) => ({
    projectId,
    project: { apps: [{ id: `${projectId}-web`, name: "web" }] },
    createApps: false,
    deleteApps: false,
    writeApps: false,
    readApps: false,
    roleAppPermissions: [],
    ...patch,
});

const group = (roleProjectPermissions: UserGroupExtended["roleProjectPermissions"], canAccessBackups = false) => ({
    id: "group",
    name: "Group",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    canAccessBackups,
    everyProject: false,
    organizationId: "org-a",
    roleProjectPermissions,
});

const session = (organizationRole: string, userGroup?: UserGroupExtended, platformRole?: string): UserSession => ({
    userId: "user-a",
    email: "a@example.com",
    organizationId: "org-a",
    organizationRole,
    platformRole,
    userGroup,
});

const PROJECTS = ["p-1", "p-2"];
const STANDING = { banned: false, twoFactorEnabled: true };

describe("permissionSummary", () => {
    it("gives an owner every Project and every setting", () => {
        expect(permissionSummary(session("owner"), PROJECTS, STANDING)).toEqual({
            can: {
                manageOrganization: true,
                manageTeam: true,
                manageIntegrations: true,
                manageCompute: true,
                manageDomains: true,
                accessBackups: true,
                operator: null,
            },
            projects: {
                "p-1": { read: true, createApps: true, deleteApps: true, writeApps: true },
                "p-2": { read: true, createApps: true, deleteApps: true, writeApps: true },
            },
            apps: {},
        });
    });

    it("gives the built-in Member group every Project to read and deploy, and nothing to create or delete", () => {
        // The Member group's permissions, as user-group.service expands everyProject.
        const member = group(PROJECTS.map((id) => projectPermission(id, { readApps: true, writeApps: true })));
        const summary = permissionSummary(session("member", member), PROJECTS, STANDING);
        expect(summary.projects).toEqual({
            "p-1": { read: true, createApps: false, deleteApps: false, writeApps: true },
            "p-2": { read: true, createApps: false, deleteApps: false, writeApps: true },
        });
        expect(summary.can).toMatchObject({ manageTeam: false, manageCompute: false, accessBackups: false });
    });

    it("lists only the Projects a custom group reads, and the Apps it names one by one", () => {
        const custom = group(
            [
                projectPermission("p-1", {
                    roleAppPermissions: [
                        {
                            id: "r",
                            appId: "p-1-web",
                            permission: "READWRITE",
                            roleProjectPermissionId: null,
                            createdAt: new Date(0),
                            updatedAt: new Date(0),
                        },
                        {
                            id: "s",
                            appId: "p-1-api",
                            permission: "READ",
                            roleProjectPermissionId: null,
                            createdAt: new Date(0),
                            updatedAt: new Date(0),
                        },
                    ],
                }),
            ],
            true,
        );
        const summary = permissionSummary(session("member", custom), PROJECTS, STANDING);
        expect(Object.keys(summary.projects)).toEqual(["p-1"]);
        expect(summary.apps).toEqual({ "p-1-web": "write", "p-1-api": "read" });
        expect(summary.can.accessBackups).toBe(true);
    });

    it.each([
        ["platform_owner", "owner"],
        ["platform_operator", "manager"],
        ["platform_support", "reader"],
        ["platform_auditor", "reader"],
        [undefined, null],
    ])("names the operator level of %s as %s", (platformRole, operator) => {
        expect(permissionSummary(session("member", undefined, platformRole), [], STANDING).can.operator).toBe(operator);
    });

    it("offers an operator only reading without two-factor sign-in, and nothing once suspended", () => {
        const operator = session("member", undefined, "platform_operator");
        expect(permissionSummary(operator, [], { banned: false, twoFactorEnabled: false }).can.operator).toBe("reader");
        expect(permissionSummary(operator, [], { banned: true, twoFactorEnabled: true }).can.operator).toBe(null);
    });
});
