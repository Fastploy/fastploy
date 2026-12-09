import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import { accountContracts } from "@/shared/contracts/v1/account";

export const accountRoutes = [
    bind(accountContracts.whoami, async ({ identity }) => {
        const { session, scope } = identity;
        const organization = await dataAccess.client.organization.findUniqueOrThrow({
            where: { id: session.organizationId },
            select: { id: true, name: true },
        });
        return {
            email: session.email,
            organization,
            organizationRole: session.organizationRole,
            key: scope ?? { role: "FULL", projectIds: [], environmentIds: [] },
        };
    }),
];
