import type { UserSession } from "../model/sim-session.model";
import { UserGroupUtils } from "./role.utils";

it("requires unrestricted Project read access before exposing a whole Stack draft", () => {
    const permission = {
        projectId: "project",
        readApps: true,
        writeApps: false,
        roleAppPermissions: [{ appId: "one-app", permission: "READ" }],
    };
    const session = {
        userGroup: { name: "developer", roleProjectPermissions: [permission] },
    } as unknown as UserSession;
    expect(UserGroupUtils.sessionHasReadAccessToProject(session, "project")).toBe(true);
    expect(UserGroupUtils.sessionCanReadWholeProject(session, "project")).toBe(false);
    permission.roleAppPermissions = [];
    expect(UserGroupUtils.sessionCanReadWholeProject(session, "project")).toBe(true);
    permission.readApps = false;
    expect(UserGroupUtils.sessionCanReadWholeProject(session, "project")).toBe(false);
});
