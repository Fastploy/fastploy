import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import cliDeviceAuthorizationService from "@/server/auth/cli-device-authorization.service";
import projectService from "@/server/projects/project.service";
import { deviceContracts } from "@/shared/contracts/app/device";

async function organizationName(organizationId: string) {
    const organization = await dataAccess.client.organization.findUnique({
        where: { id: organizationId },
        select: { name: true },
    });
    return organization?.name ?? "";
}

export const deviceRoutes = [
    bind(deviceContracts.getDeviceLogin, async ({ identity: { session }, query }) => {
        const pending = query.code ? await cliDeviceAuthorizationService.getPending(query.code) : null;
        if (!pending) return { pending: null };
        const [organization, projects] = await Promise.all([
            organizationName(session.organizationId),
            projectService.getReadable(session),
        ]);
        return {
            pending: {
                userCode: pending.userCode,
                deviceName: pending.deviceName,
                organizationName: organization,
                projects,
            },
        };
    }),
    bind(deviceContracts.approveDeviceLogin, async ({ identity: { session }, body: { code, ...approval } }) => {
        await cliDeviceAuthorizationService.approve(code, session.userId, session.organizationId, approval);
        return undefined;
    }),
    bind(deviceContracts.denyDeviceLogin, async ({ body }) => {
        await cliDeviceAuthorizationService.deny(body.code);
        return undefined;
    }),
];
