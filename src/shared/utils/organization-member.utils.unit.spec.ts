import { isOrganizationAdmin, memberRemovalRefusal } from "./organization-member.utils";

const member = (organizationRole: string, email = "member@example.com") => ({ email, organizationRole });

describe("isOrganizationAdmin", () => {
    it("counts owners and admins by their role alone", () => {
        expect(isOrganizationAdmin(member("owner"))).toBe(true);
        expect(isOrganizationAdmin(member("admin"))).toBe(true);
        expect(isOrganizationAdmin(member("member"))).toBe(false);
    });
});

describe("memberRemovalRefusal", () => {
    const actor = { email: "admin@example.com" };

    it("says why the Team page can't remove yourself or an admin, and nothing for a member", () => {
        expect(memberRemovalRefusal(member("admin", "admin@example.com"), actor)).toBe("You can't remove yourself.");
        expect(memberRemovalRefusal(member("owner"), actor)).toBe("Owners and admins can't be removed here.");
        expect(memberRemovalRefusal(member("admin"), actor)).toBe("Owners and admins can't be removed here.");
        expect(memberRemovalRefusal(member("member"), actor)).toBeUndefined();
    });
});
