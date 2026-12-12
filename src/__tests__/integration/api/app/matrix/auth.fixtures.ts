import type { authContracts } from "@/shared/contracts/app/auth";
import type { Fixture } from "./matrix.utils";

export function authFixtures() {
    const password = "a-long-matrix-password";
    return {
        registerAccount: {
            body: { name: "Ada Lovelace", email: "new-account@example.com", password, confirmPassword: password },
        },
        screenPassword: { body: { password } },
        getSignInOptions: {},
        getInvitation: { query: { id: "missing-invitation" } },
        listOwnInvitations: {},
        createOwnOrganization: { body: { organizationName: "Own" } },
    } satisfies Record<keyof typeof authContracts, Fixture>;
}
