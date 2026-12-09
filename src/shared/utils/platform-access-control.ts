import { createAccessControl } from "better-auth/plugins";
import { defaultStatements } from "better-auth/plugins/admin/access";

export const platformAccessControl = createAccessControl(defaultStatements);

export const platformRoles = {
    // Fastploy owns every privileged mutation so audit reasons, 2FA, last-owner
    // protection, and session revocation cannot be bypassed through stock Admin APIs.
    platform_owner: platformAccessControl.newRole({ user: [], session: [] }),
    platform_operator: platformAccessControl.newRole({ user: [], session: [] }),
    platform_support: platformAccessControl.newRole({ user: [], session: [] }),
    platform_auditor: platformAccessControl.newRole({ user: [], session: [] }),
    user: platformAccessControl.newRole({ user: [], session: [] }),
} as const;
