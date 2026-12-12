import { bind } from "@/api/bind";
import organizationService from "@/server/auth/organization.service";
import paletteService from "@/server/projects/palette.service";
import { shellContracts } from "@/shared/contracts/app/shell";

export const shellRoutes = [
    bind(shellContracts.searchPalette, ({ identity: { session }, query }) => paletteService.search(session, query.q)),
    bind(shellContracts.saveOrganizationName, async ({ identity: { session }, body }) => {
        await organizationService.rename(session.organizationId, body.name);
        return { name: body.name };
    }),
];
