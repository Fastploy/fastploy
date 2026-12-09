import { bind } from "@/api/bind";
import computeService from "@/server/compute/compute.service";
import securityActivityService from "@/server/compute/security-activity.service";
import { computeContracts } from "@/shared/contracts/v1/compute";

export const computeRoutes = [
    bind(computeContracts.listComputes, async ({ identity }) => {
        const computes = await computeService.getAllForOrganization(identity.session.organizationId);
        return computes.map(({ id, name, status }) => ({ id, name, status }));
    }),
    // Like the Security tab: owners and admins, with a key not limited to some Projects.
    bind(computeContracts.listSecurityActivity, async ({ query, resolved: { compute } }) => {
        return securityActivityService.list(compute.id, query);
    }),
];
