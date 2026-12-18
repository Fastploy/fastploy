import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import { auth } from "@/server/auth/better-auth";
import { assertPasswordNotCompromised } from "@/server/auth/password-policy.utils";
import userService from "@/server/auth/user.service";
import { isEmailDeliveryEnabled } from "@/server/config/platform-config";
import emailService from "@/server/platform/email.service";
import { requiredPublicOrigin } from "@/server/utils/public-origin.utils";
import { authContracts } from "@/shared/contracts/app/auth";
import type { RegisterFormInputSchema } from "@/shared/model/auth-form";
import { memberGroupName } from "@/shared/model/role-extended.model";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";
import { safeAuthCallback } from "@/shared/utils/auth-redirect.utils";

/**
 * An address that already has an account gets the answer a new one gets, and its owner an email pointing to
 * sign-in, so sign-up reveals no accounts. Without required verification there is no email to hide behind.
 */
async function answerExistingAccount(email: string, requiresVerification: boolean | undefined) {
    if (!requiresVerification)
        throw new ServiceException("An account with this email already exists. Sign in instead.");
    // Awaited like the verification email a new account gets, so both answers take as long.
    await emailService.sendSignUpAttempt(email, `${requiredPublicOrigin()}/auth`).catch(() => undefined);
    return { next: "verify" as const };
}

/** What an invitation lets its person do, as Settings → Team names it: Admin, or the group they join. */
async function invitedRole(role: string, userGroupId: string | null) {
    if (role === "admin") return "Admin";
    if (!userGroupId) return memberGroupName;
    const group = await dataAccess.client.userGroup.findUnique({ where: { id: userGroupId }, select: { name: true } });
    return group?.name ?? memberGroupName;
}

async function createAccount(email: string, { name, password, organizationName }: RegisterFormInputSchema) {
    const invited = (await userService.pendingInvitations(email)).length > 0;
    if (invited && !organizationName) await userService.registerInvitedUser(email, password, { name });
    else await userService.registerUser(email, password, { name, organizationName });
}

export const authRoutes = [
    bind(authContracts.registerAccount, async ({ body, request }) => {
        const email = body.email.toLowerCase();
        const requiresVerification = auth.options.emailAndPassword?.requireEmailVerification;
        if (requiresVerification) await emailService.assertConfigured();
        await assertPasswordNotCompromised(body.password);
        if (await userService.emailInUse(email)) return answerExistingAccount(email, requiresVerification);
        await createAccount(email, body);
        if (!requiresVerification) return { next: "signIn" as const };
        try {
            await auth.api.sendVerificationEmail({
                headers: request.headers,
                body: { email, callbackURL: safeAuthCallback(body.callbackURL) },
            });
        } catch {
            throw new ServiceException(
                "Account created, but the verification email didn't send. Sign in to get another.",
            );
        }
        return { next: "verify" as const };
    }),
    bind(authContracts.screenPassword, async ({ body }) => {
        await assertPasswordNotCompromised(body.password);
        return undefined;
    }),
    bind(authContracts.getSignInOptions, async () => ({ passwordReset: isEmailDeliveryEnabled() })),
    bind(authContracts.getInvitation, async ({ query }) => {
        const invitation = await dataAccess.client.invitation.findFirst({
            where: { id: query.id, status: "pending" },
            select: {
                email: true,
                expiresAt: true,
                role: true,
                userGroupId: true,
                inviter: { select: { name: true } },
                organization: { select: { name: true, _count: { select: { members: true, projects: true } } } },
            },
        });
        if (!invitation) throw new ApiNotFoundException();
        if (!invitation.expiresAt || invitation.expiresAt <= new Date()) return { expired: true as const };
        return {
            expired: false as const,
            email: invitation.email,
            organizationName: invitation.organization.name,
            invitedBy: invitation.inviter.name || null,
            role: await invitedRole(invitation.role, invitation.userGroupId),
            members: invitation.organization._count.members,
            projects: invitation.organization._count.projects,
        };
    }),
    bind(authContracts.listOwnInvitations, ({ identity }) => userService.pendingInvitations(identity.session.email)),
    bind(authContracts.createOwnOrganization, async ({ identity: { session }, body }) => {
        await userService.createOrganizationForUser(session.userId, session.email, body.organizationName);
        return undefined;
    }),
];
