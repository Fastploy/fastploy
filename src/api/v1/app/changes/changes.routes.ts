import { bind } from "@/api/bind";
import stagedChangesService from "@/server/apps/staged-changes.service";
import { appChangeContracts } from "@/shared/contracts/v1/app-changes";

export const appChangeRoutes = [
    bind(appChangeContracts.listAppChanges, async ({ identity, resolved }) => {
        const { app } = resolved;
        const changes = await stagedChangesService.list(identity.session.organizationId, app.environmentId, [app.id]);
        return { changes: changes[app.id] ?? [] };
    }),
    bind(appChangeContracts.discardAppChanges, async ({ body, identity, resolved }) => {
        const { app } = resolved;
        return {
            changes: await stagedChangesService.discard(identity.session.organizationId, app.id, body.keys),
        };
    }),
];
