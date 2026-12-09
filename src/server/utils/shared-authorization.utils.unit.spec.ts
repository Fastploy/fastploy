import dataAccess from "@/server/adapters/db.client";
import { ForbiddenException, ServiceException } from "@/shared/model/service.exception.model";
import type { UserGroupExtended, UserSession } from "@/shared/model/sim-session.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import {
    ensureAuthenticated,
    ensureCreateAppInProject,
    ensureDeleteAppInProject,
    ensureKeyScope,
    ensureOrgAdmin,
    ensureReadApp,
    ensureReadProject,
    ensureUnlimitedKey,
    ensureWriteApp,
    type KeyScope,
    keyReaches,
    type RequesterIdentity,
} from "./shared-authorization.utils";

vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { app: { findFirst: vi.fn() }, project: { findFirst: vi.fn() } } },
}));
vi.mock("@/shared/utils/role.utils", () => ({
    UserGroupUtils: {
        isAdmin: vi.fn(),
        sessionHasReadAccessForApp: vi.fn(),
        sessionHasWriteAccessForApp: vi.fn(),
        sessionHasReadAccessToProject: vi.fn(),
        sessionCanCreateNewAppsForProject: vi.fn(),
        sessionCanDeleteAppsForProject: vi.fn(),
    },
}));

const mockUserGroupUtils = vi.mocked(UserGroupUtils);

function makeUserGroup(overrides: Partial<UserGroupExtended> = {}): UserGroupExtended {
    return {
        id: "group-1",
        name: "User",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        canAccessBackups: false,
        everyProject: false,
        organizationId: "org-1",
        roleProjectPermissions: [],
        ...overrides,
    };
}

function makeSession(userGroup?: UserGroupExtended): UserSession {
    return {
        userId: "user-1",
        email: "user@example.com",
        organizationId: "org-1",
        organizationRole: "member",
        platformRole: undefined,
        userGroup,
    };
}

function makeIdentity(overrides: Partial<RequesterIdentity> = {}): RequesterIdentity {
    return {
        type: "session",
        session: makeSession(makeUserGroup()),
        ...overrides,
    };
}

describe("shared-authorization.utils", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    describe("ensureAuthenticated", () => {
        it("returns identity when session is present", () => {
            const identity = makeIdentity();
            expect(ensureAuthenticated(identity)).toBe(identity);
        });

        it("throws when identity is null", () => {
            expect(() => ensureAuthenticated(null)).toThrow(ServiceException);
        });

        it("throws when identity is undefined", () => {
            expect(() => ensureAuthenticated(undefined)).toThrow(ServiceException);
        });

        it("throws when session is missing", () => {
            expect(() => ensureAuthenticated({ type: "session", session: null })).toThrow(ServiceException);
        });
    });

    describe("ensureOrgAdmin", () => {
        it("does not throw when user is admin", () => {
            mockUserGroupUtils.isAdmin.mockReturnValue(true);
            expect(() => ensureOrgAdmin(makeIdentity())).not.toThrow();
        });

        it("throws when user is not admin", () => {
            mockUserGroupUtils.isAdmin.mockReturnValue(false);
            expect(() => ensureOrgAdmin(makeIdentity())).toThrow(ForbiddenException);
        });

        it("asks the one admin check, which reads the member's role", () => {
            mockUserGroupUtils.isAdmin.mockReturnValue(false);
            const identity = makeIdentity({ session: { ...makeSession(), organizationRole: "admin" } });
            expect(() => ensureOrgAdmin(identity)).toThrow(ForbiddenException);
            expect(mockUserGroupUtils.isAdmin).toHaveBeenCalledWith(identity.session);
        });
    });

    describe.each([
        { check: ensureReadApp, rule: "sessionHasReadAccessForApp", target: "app" },
        { check: ensureWriteApp, rule: "sessionHasWriteAccessForApp", target: "app" },
        { check: ensureReadProject, rule: "sessionHasReadAccessToProject", target: "project" },
        { check: ensureCreateAppInProject, rule: "sessionCanCreateNewAppsForProject", target: "project" },
        { check: ensureDeleteAppInProject, rule: "sessionCanDeleteAppsForProject", target: "project" },
    ] as const)("$check.name", ({ check, rule, target }) => {
        const lookup = () => vi.mocked(dataAccess.client[target].findFirst);

        beforeEach(() => {
            lookup().mockResolvedValue({ id: "id-1" } as never);
        });

        it("passes when the rule allows it and the row is the requester's Organization's", async () => {
            mockUserGroupUtils[rule].mockReturnValue(true);
            await expect(check(makeIdentity(), "id-1")).resolves.toBeUndefined();
            expect(lookup()).toHaveBeenCalledWith(
                expect.objectContaining({ where: expect.objectContaining({ id: "id-1" }) }),
            );
        });

        it("refuses what the rule refuses", async () => {
            mockUserGroupUtils[rule].mockReturnValue(false);
            await expect(check(makeIdentity(), "id-1")).rejects.toThrow(ForbiddenException);
        });

        it("refuses another Organization's row, for an owner too", async () => {
            mockUserGroupUtils[rule].mockReturnValue(true);
            lookup().mockResolvedValue(null);
            const owner = makeIdentity({ session: { ...makeSession(), organizationRole: "owner" } });
            await expect(check(owner, "id-of-org-2")).rejects.toThrow(ForbiddenException);
            expect(lookup()).toHaveBeenCalledWith(
                expect.objectContaining({
                    where:
                        target === "app"
                            ? { id: "id-of-org-2", project: { organizationId: "org-1" } }
                            : { id: "id-of-org-2", organizationId: "org-1" },
                }),
            );
        });
    });
});

describe("REST API key scope", () => {
    const keyIdentity = (scope?: KeyScope) => ({ type: "apiKey", session: {}, scope }) as unknown as RequesterIdentity;
    const target = { projectId: "p-1", environmentId: "e-1" };

    it("lets sessions and unlimited keys do anything their user can", () => {
        expect(() => ensureKeyScope(keyIdentity(), "FULL", target)).not.toThrow();
        const unlimited = keyIdentity({ role: "FULL", projectIds: [], environmentIds: [] });
        expect(() => ensureKeyScope(unlimited, "FULL", target)).not.toThrow();
        expect(() => ensureUnlimitedKey(unlimited)).not.toThrow();
        expect(() => ensureUnlimitedKey(keyIdentity())).not.toThrow();
    });

    it.each<[KeyScope, "FULL" | "DEPLOY" | "READ", string]>([
        [{ role: "READ", projectIds: [], environmentIds: [] }, "DEPLOY", "This API key can only read."],
        [{ role: "DEPLOY", projectIds: [], environmentIds: [] }, "FULL", "This API key can only deploy."],
        [{ role: "FULL", projectIds: ["p-2"], environmentIds: [] }, "READ", "limited to other Projects."],
        [{ role: "FULL", projectIds: ["p-1"], environmentIds: ["e-2"] }, "READ", "limited to other Environments."],
    ])("refuses a key with %j for %s", (scope, role, message) => {
        expect(() => ensureKeyScope(keyIdentity(scope), role, target)).toThrow(message);
    });

    it("lets a key act within its Projects and Environments with a role that allows it", () => {
        const deploy = keyIdentity({ role: "DEPLOY", projectIds: ["p-1"], environmentIds: ["e-1"] });
        expect(() => ensureKeyScope(deploy, "DEPLOY", target)).not.toThrow();
        expect(() => ensureKeyScope(deploy, "READ", { projectId: "p-1" })).not.toThrow();
        expect(keyReaches(deploy, target)).toBe(true);
        expect(keyReaches(deploy, { projectId: "p-1", environmentId: "e-2" })).toBe(false);
        expect(keyReaches(deploy, { projectId: "p-2" })).toBe(false);
    });

    it("keeps Organization-wide changes to keys without limits", () => {
        for (const scope of [
            { role: "DEPLOY", projectIds: [], environmentIds: [] },
            { role: "FULL", projectIds: ["p-1"], environmentIds: [] },
            { role: "FULL", projectIds: [], environmentIds: ["e-1"] },
        ] as KeyScope[])
            expect(() => ensureUnlimitedKey(keyIdentity(scope))).toThrow(ForbiddenException);
    });
});
