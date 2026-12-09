import type * as z from "zod";
import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import { permissionSummary } from "@/server/auth/permission-summary.utils";
import { meContracts } from "@/shared/contracts/app/me";
import type { UserSession } from "@/shared/model/sim-session.model";

export async function readMe(session: UserSession): Promise<z.input<typeof meContracts.getMe.response>> {
    const [user, memberships, projects] = await Promise.all([
        dataAccess.client.user.findUniqueOrThrow({
            where: { id: session.userId },
            select: { id: true, email: true, name: true, twoFactorEnabled: true, banned: true },
        }),
        dataAccess.client.member.findMany({
            where: { userId: session.userId, organization: { platformStatus: "ACTIVE" } },
            select: { organization: { select: { id: true, name: true } } },
            orderBy: { createdAt: "asc" },
        }),
        dataAccess.client.project.findMany({
            where: { organizationId: session.organizationId, deletionRequestedAt: null },
            select: { id: true },
            orderBy: { createdAt: "asc" },
        }),
    ]);
    const twoFactorEnabled = user.twoFactorEnabled === true;
    const organizations = memberships.map(({ organization }) => organization);
    const active = organizations.find(({ id }) => id === session.organizationId);
    return {
        user: { id: user.id, email: user.email, name: user.name, twoFactorEnabled },
        organization: active ? { ...active, role: session.organizationRole } : null,
        organizations,
        platformRole: session.platformRole ?? null,
        ...permissionSummary(
            session,
            projects.map(({ id }) => id),
            { banned: user.banned === true, twoFactorEnabled },
        ),
    };
}

export const meRoutes = [bind(meContracts.getMe, ({ identity }) => readMe(identity.session))];
