import * as z from "zod";

/** The console changes an operator confirms with two-factor authentication. */
const OPERATOR_ACTIONS = [
    "setOrganizationStatus",
    "setUserBan",
    "revokeUserSessions",
    "setUserEmailVerified",
    "resetUserTwoFactor",
    "sendUserPasswordReset",
    "setOrganizationMemberRole",
    "removeOrganizationMember",
    "deleteUserAccount",
    "setPlatformRole",
    "invitePlatformMember",
    "revokePlatformInvitation",
    "cleanupOldTmpFiles",
    "updateRegistry",
    "purgeRegistryImages",
    "deleteOldAppLogs",
    "setOpenApiSpecEnabled",
] as const;

/**
 * One console change: what it does and what it does it to. A two-factor confirmation is issued for one change
 * and spends only on it, so a confirmation a refused change left behind can't approve a different one.
 */
export const operatorChangeSchema = z.object({
    action: z.enum(OPERATOR_ACTIONS),
    target: z.string().trim().min(1).max(320),
});

export type OperatorChange = z.infer<typeof operatorChangeSchema>;

/** The target of a change that has no record of its own yet, or acts on the whole platform. */
export const PLATFORM_TARGET = "platform";
