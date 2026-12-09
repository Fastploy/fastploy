import { platformRoles } from "./platform-access-control";

describe("platform access control", () => {
    it("blocks Better Auth stock Admin endpoints for every Fastploy operator role", () => {
        for (const role of [
            platformRoles.platform_owner,
            platformRoles.platform_operator,
            platformRoles.platform_support,
            platformRoles.platform_auditor,
        ]) {
            expect(role.authorize({ user: ["delete"] }).success).toBe(false);
            expect(role.authorize({ user: ["set-role"] }).success).toBe(false);
            expect(role.authorize({ session: ["revoke"] }).success).toBe(false);
        }
    });
});
