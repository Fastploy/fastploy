import { adminClient, organizationClient, twoFactorClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";
import { platformAccessControl, platformRoles } from "@/shared/utils/platform-access-control";

export const authClient = createAuthClient({
    plugins: [
        adminClient({ ac: platformAccessControl, roles: platformRoles }),
        twoFactorClient(),
        organizationClient(),
    ],
});
