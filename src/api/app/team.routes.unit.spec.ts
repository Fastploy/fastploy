const mocks = vi.hoisted(() => ({
    users: vi.fn(),
    userById: vi.fn(),
    removeMember: vi.fn(),
    groups: vi.fn(),
    setAccess: vi.fn(),
    saveGroup: vi.fn(),
    deleteGroup: vi.fn(),
    invitations: vi.fn(),
    invite: vi.fn(),
    revoke: vi.fn(),
    resend: vi.fn(),
    projects: vi.fn(),
    resolve: vi.fn(),
}));
vi.mock("@/server/auth/user.service", () => ({
    default: { getAllUsers: mocks.users, getUserById: mocks.userById, removeMember: mocks.removeMember },
}));
vi.mock("@/server/auth/user-group.service", () => ({
    default: {
        getAll: mocks.groups,
        setMemberAccess: mocks.setAccess,
        saveWithPermissions: mocks.saveGroup,
        deleteById: mocks.deleteGroup,
    },
}));
vi.mock("@/server/auth/organization-invitation.service", () => ({
    default: { listForTeam: mocks.invitations, invite: mocks.invite, revoke: mocks.revoke, resend: mocks.resend },
}));
vi.mock("@/server/projects/project.service", () => ({ default: { getAll: mocks.projects } }));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve, consumedParams: () => [] }));

import { appApi, MEMBER, OWNER } from "./app-api-test.utils";
import { teamRoutes } from "./team.routes";

const at = new Date("2026-11-01T00:00:00Z");
const member = (id: string, organizationRole: string, email = `${id}@example.com`) => ({
    id,
    memberId: `m-${id}`,
    name: id,
    email,
    organizationRole,
    userGroupId: null,
    userGroup: null,
    createdAt: at,
    updatedAt: at,
});

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: { row: { id: "m-u2", userId: "u2" } }, subject: {} });
});

describe("Team on /api/app", () => {
    it("reads members, groups, invitations and the Projects a group can name, for admins only", async () => {
        mocks.users.mockResolvedValue([member("u1", "owner")]);
        mocks.groups.mockResolvedValue([]);
        mocks.invitations.mockResolvedValue([]);
        mocks.projects.mockResolvedValue([{ id: "p-1", name: "Shop", apps: [{ id: "a-1", name: "web", extra: 1 }] }]);
        const { status, json } = await appApi(teamRoutes)("GET", "/team");
        expect(status).toBe(200);
        expect(json.projects).toEqual([{ id: "p-1", name: "Shop", apps: [{ id: "a-1", name: "web" }] }]);
        expect(json.members[0]).toMatchObject({ id: "u1", memberId: "m-u1", createdAt: at.toISOString() });
        expect((await appApi(teamRoutes, MEMBER)("GET", "/team")).status).toBe(403);
    });

    it("invites someone new and changes a member's access, but not one's own", async () => {
        const call = appApi(teamRoutes);
        await call("POST", "/team/members", { body: { email: "new@example.com", access: "group-1" } });
        expect(mocks.invite).toHaveBeenCalledWith("org-1", "new@example.com", "group-1", expect.any(Headers));
        await call("POST", "/team/members", { body: { id: "u2", email: "u2@example.com", access: "admin" } });
        expect(mocks.setAccess).toHaveBeenCalledWith("org-1", "u2", "admin");
        const own = await call("POST", "/team/members", { body: { email: OWNER.email, access: "admin" } });
        expect(own.json.detail).toBe("Change your own details in Account and security.");
    });

    it("gives selected members one access, keeping owners out", async () => {
        mocks.users.mockResolvedValue([member("u1", "owner"), member("u2", "member"), member("u3", "member")]);
        const call = appApi(teamRoutes);
        await call("POST", "/team/members/access", { body: { userIds: ["u2", "u3"], access: "group-1" } });
        expect(mocks.setAccess.mock.calls).toEqual([
            ["org-1", "u2", "group-1"],
            ["org-1", "u3", "group-1"],
        ]);
        const refused = await call("POST", "/team/members/access", { body: { userIds: ["u1"], access: "admin" } });
        expect(refused.json.detail).toBe("Owners keep full access. Leave them out.");
    });

    it("removes a member, never an admin", async () => {
        const call = appApi(teamRoutes);
        mocks.userById.mockResolvedValueOnce(member("u2", "member"));
        expect((await call("DELETE", "/team/members/m-u2")).status).toBe(200);
        expect(mocks.removeMember).toHaveBeenCalledWith("org-1", "u2");
        mocks.userById.mockResolvedValueOnce(member("u2", "admin"));
        expect((await call("DELETE", "/team/members/m-u2")).json.detail).toBe(
            "Owners and admins can't be removed here.",
        );
        expect(mocks.removeMember).toHaveBeenCalledTimes(1);
    });

    it("saves and deletes groups, and revokes and resends invitations", async () => {
        const call = appApi(teamRoutes);
        await call("POST", "/team/groups", { body: { name: "Ops" } });
        expect(mocks.saveGroup).toHaveBeenCalledWith("org-1", {
            name: "Ops",
            canAccessBackups: false,
            roleProjectPermissions: [],
        });
        await call("DELETE", "/team/groups/group-1");
        expect(mocks.deleteGroup).toHaveBeenCalledWith("org-1", "group-1");
        await call("DELETE", "/team/invitations/inv-1");
        expect(mocks.revoke).toHaveBeenCalledWith("org-1", "inv-1", expect.any(Headers));
        await call("POST", "/team/invitations/inv-1/resend");
        expect(mocks.resend).toHaveBeenCalledWith("org-1", "inv-1", expect.any(Headers));
    });
});
