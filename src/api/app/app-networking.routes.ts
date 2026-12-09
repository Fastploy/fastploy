import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import exposureAddressService from "@/server/apps/exposure-address.service";
import type { RequesterIdentity } from "@/server/utils/shared-authorization.utils";
import { appNetworkingContracts } from "@/shared/contracts/app/app-networking";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";

async function ensureOwnChild(kind: "appPort" | "appPublicPort" | "appBasicAuth", appId: string, id?: string | null) {
    if (!id) return;
    const where = { where: { id, appId }, select: { id: true } };
    const found = await {
        appPort: () => dataAccess.client.appPort.findFirst(where),
        appPublicPort: () => dataAccess.client.appPublicPort.findFirst(where),
        appBasicAuth: () => dataAccess.client.appBasicAuth.findFirst(where),
    }[kind]();
    if (!found) throw new ApiNotFoundException();
}

const actorOf = ({ session }: RequesterIdentity) => ({
    type: "USER" as const,
    userId: session.userId,
    email: session.email,
});

async function saveAccess(identity: RequesterIdentity, appId: string, change: object) {
    const before = await appService.getAccess(appId);
    await appService.save({ id: appId, ...change });
    await appService.recordAccessChanges(appId, before, actorOf(identity));
}

export const appNetworkingRoutes = [
    bind(appNetworkingContracts.saveAppPort, async ({ params, body: { id, ...port } }) => {
        await ensureOwnChild("appPort", params.appId, id);
        await appService.savePort({ ...port, id, appId: params.appId });
        return undefined;
    }),
    bind(appNetworkingContracts.deleteAppPort, async ({ params }) => {
        await appService.deletePortById(params.portId);
        return undefined;
    }),
    bind(appNetworkingContracts.saveAppPublicPort, async ({ params, body: { id, ...exposure } }) => {
        await ensureOwnChild("appPublicPort", params.appId, id);
        await appService.savePublicPort({ ...exposure, id, appId: params.appId });
        return undefined;
    }),
    bind(appNetworkingContracts.listAppPortAddresses, async ({ params }) => {
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: params.appId },
            select: {
                id: true,
                environmentId: true,
                environment: { select: { computeId: true } },
                publicPorts: {
                    select: { port: true, publicPort: true, protocol: true, keepClientAddress: true },
                    orderBy: [{ publicPort: "asc" }, { protocol: "asc" }],
                },
            },
        });
        return (await exposureAddressService.forApps([app])).get(app.id) ?? [];
    }),
    bind(appNetworkingContracts.deleteAppPublicPort, async ({ params }) => {
        await appService.deletePublicPortById(params.publicPortId);
        return undefined;
    }),
    bind(appNetworkingContracts.saveAppBasicAuth, async ({ params, body: { id, ...login } }) => {
        await ensureOwnChild("appBasicAuth", params.appId, id);
        await appService.saveBasicAuth({ ...login, id: id ?? undefined, appId: params.appId });
        await appService.applyAccess(params.appId);
        return undefined;
    }),
    bind(appNetworkingContracts.deleteAppBasicAuth, async ({ params }) => {
        await appService.deleteBasicAuthById(params.basicAuthId);
        await appService.applyAccess(params.appId);
        return undefined;
    }),
    bind(appNetworkingContracts.saveAppProtection, async ({ identity, params, body }) => {
        await saveAccess(identity, params.appId, { protection: body.protection });
        await appService.applyAccess(params.appId);
        return undefined;
    }),
    bind(appNetworkingContracts.saveAppTrafficRules, async ({ params, body }) => {
        await appService.save({ id: params.appId, ...body });
        return undefined;
    }),
    bind(appNetworkingContracts.saveAppTrafficProtection, async ({ identity, params, body }) => {
        await saveAccess(identity, params.appId, body);
        await appService.applyAccess(params.appId);
        return undefined;
    }),
];
