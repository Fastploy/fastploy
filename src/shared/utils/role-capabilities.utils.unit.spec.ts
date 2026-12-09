import type { UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "./role.utils";

function session(createApps: boolean, deleteApps: boolean, organizationRole = "member"): UserSession {
    return {
        userId: "user",
        email: "user@example.com",
        organizationId: "organization",
        organizationRole,
        userGroup: {
            id: "group",
            name: "Developers",
            organizationId: "organization",
            canAccessBackups: false,
            everyProject: false,
            createdAt: new Date(0),
            updatedAt: new Date(0),
            roleProjectPermissions: [
                {
                    projectId: "project",
                    project: { apps: [] },
                    roleAppPermissions: [],
                    readApps: true,
                    writeApps: true,
                    createApps,
                    deleteApps,
                },
            ],
        },
    };
}

it.each([
    { create: false, remove: false },
    { create: true, remove: false },
    { create: false, remove: true },
    { create: true, remove: true },
])("keeps project creation/deletion capabilities independent: $create/$remove", ({ create, remove }) => {
    const user = session(create, remove);
    expect(UserGroupUtils.sessionCanCreateNewAppsForProject(user, "project")).toBe(create);
    expect(UserGroupUtils.sessionCanDeleteAppsForProject(user, "project")).toBe(remove);
    expect(UserGroupUtils.sessionCanCreateNewAppsForProject(user, "other")).toBe(false);
    expect(UserGroupUtils.sessionCanDeleteAppsForProject(user, "other")).toBe(false);
});

it("keeps administrator override when project permission is absent", () => {
    const user = session(false, false, "admin");
    expect(UserGroupUtils.sessionCanCreateNewAppsForProject(user, "other")).toBe(true);
    expect(UserGroupUtils.sessionCanDeleteAppsForProject(user, "other")).toBe(true);
});
