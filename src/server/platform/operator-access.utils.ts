import type { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import { isPlatformRole, type PlatformRole } from "@/shared/utils/platform-role.utils";

/**
 * Refuses an operator whose role no longer allows the change, who was suspended or deleted, or who turned two-factor
 * sign-in off since the session began.
 */
export async function requireCurrentOperator(
    transaction: Prisma.TransactionClient,
    session: { userId: string },
    permission: (role: PlatformRole) => boolean,
    message: string,
) {
    const actor = await transaction.user.findUnique({
        where: { id: session.userId },
        select: { role: true, banned: true, deletedAt: true, twoFactorEnabled: true },
    });
    if (
        !actor ||
        actor.banned ||
        actor.deletedAt ||
        !isPlatformRole(actor.role) ||
        !permission(actor.role) ||
        !actor.twoFactorEnabled
    ) {
        throw new ServiceException(message);
    }
}
