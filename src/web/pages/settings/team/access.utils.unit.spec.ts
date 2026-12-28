import { accessDescription, accessLabel, accessOptions, currentAccess, defaultAccess } from "./access.utils";

const groups = [
    { id: "g-dev", name: "Developers" },
    { id: "g-member", name: "Member" },
];

describe("Team access", () => {
    it("offers Admin, Member, then the custom groups", () => {
        expect(accessOptions(groups)).toEqual([
            ["admin", "Admin"],
            ["g-member", "Member"],
            ["g-dev", "Developers"],
        ]);
        expect(accessOptions([])).toEqual([["admin", "Admin"]]);
    });

    it("invites as Member by default, and never defaults to Admin", () => {
        expect(defaultAccess(groups)).toBe("g-member");
        expect(defaultAccess([])).toBe("");
    });

    it("reads a member's access from their role, then their group", () => {
        expect(currentAccess({ organizationRole: "admin", userGroupId: "g-dev", userGroup: null })).toBe("admin");
        expect(currentAccess({ organizationRole: "member", userGroupId: "g-dev", userGroup: null })).toBe("g-dev");
        expect(currentAccess({ organizationRole: "member", userGroupId: null, userGroup: null })).toBe("");
    });

    it("names owners, admins, a member's group, or no group", () => {
        expect(accessLabel({ organizationRole: "owner", userGroupId: null, userGroup: null })).toBe("Owner");
        expect(accessLabel({ organizationRole: "admin", userGroupId: null, userGroup: null })).toBe("Admin");
        expect(
            accessLabel({ organizationRole: "member", userGroupId: "g-dev", userGroup: { name: "Developers" } }),
        ).toBe("Developers");
        expect(accessLabel({ organizationRole: "member", userGroupId: null, userGroup: null })).toBe("No group");
    });

    it("says what each access allows", () => {
        expect(accessDescription("admin", groups)).toMatch(/^Can do everything/);
        expect(accessDescription("g-member", groups)).toBe(
            "Changes and deploys the Apps of every Project. Can't add or delete Apps, apply fastploy.yaml, open Backups, or change Compute, Domains, Integrations or the Team.",
        );
        expect(accessDescription("g-dev", groups)).toBe("Has the permissions of the Developers group.");
        expect(accessDescription("gone", groups)).toBe("Choose their access.");
    });
});
