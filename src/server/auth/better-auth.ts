import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { admin, haveIBeenPwned, organization, twoFactor } from "better-auth/plugins";
import dataAccess from "@/server/adapters/db.client";
import { organizationInvitationUrl } from "@/server/auth/invitation-link.utils";
import { COMPROMISED_PASSWORD_MESSAGE } from "@/server/auth/password-policy.utils";
import userService from "@/server/auth/user.service";
import userGroupService from "@/server/auth/user-group.service";
import { landOnSignIn } from "@/server/auth/verification-link.utils";
import { isEmailDeliveryEnabled } from "@/server/config/platform-config";
import emailService from "@/server/platform/email.service";
import { clientAddressHeaders } from "@/server/utils/client-address.utils";
import { liveChanges } from "@/server/utils/live-changes.utils";
import { configuredPublicOrigin, requiredPublicOrigin } from "@/server/utils/public-origin.utils";
import { platformAccessControl, platformRoles } from "@/shared/utils/platform-access-control";

const requireEmailVerification = process.env.NODE_ENV === "production" || isEmailDeliveryEnabled();

const trustedOrigin = configuredPublicOrigin();

/** The token rides in the fragment, so it never reaches server logs or a Referer header. */
async function sendPasswordResetEmail(email: string, token: string) {
    const url = `${requiredPublicOrigin()}/auth/reset-password#token=${encodeURIComponent(token)}`;
    await emailService.sendPasswordReset(email, url);
}

export const auth = betterAuth({
    appName: "Fastploy",
    ...(trustedOrigin ? { trustedOrigins: [trustedOrigin] } : {}),
    database: prismaAdapter(dataAccess.client, {
        provider: "postgresql",
    }),
    // Password reset links and other one-time tokens are stored as SHA-256 hashes, so a copy of the database
    // cannot use them.
    verification: { storeIdentifier: "hashed" },
    emailAndPassword: {
        enabled: true,
        disableSignUp: true,
        requireEmailVerification,
        minPasswordLength: 12,
        resetPasswordTokenExpiresIn: 60 * 60,
        revokeSessionsOnPasswordReset: true,
        sendResetPassword: async ({ user, token }) => {
            // Not awaited: an unknown address is answered at once, so a known one must not wait on SMTP either.
            // A failed delivery is logged by the email service.
            void sendPasswordResetEmail(user.email, token).catch(() => undefined);
        },
        onPasswordReset: async ({ user }) => {
            // Opening the emailed link proves the inbox is theirs, as a verification link would.
            if (!user.emailVerified) {
                await dataAccess.client.user.update({ where: { id: user.id }, data: { emailVerified: true } });
            }
            // Identifiers are hashed, so the user's other reset links are found by their value, the user ID. The
            // only other rows that hold it are two-factor trusted devices and pending two-factor sign-ins, which a
            // new password should end too.
            await dataAccess.client.verification.deleteMany({ where: { value: user.id } });
            void emailService.sendPasswordChanged(user.email).catch(() => undefined);
        },
    },
    // No cookie cache: every request reads the session from the database, so a revoked session or an Organization
    // switch counts on the very next request. A cached copy could also be rewritten by an older answer that arrived
    // late, such as a stream's, undoing a switch; the lookup it saved is one indexed read beside the membership ones.
    // Better Auth clears a `session_data` cookie a browser still holds from before.
    session: { cookieCache: { enabled: false } },
    user: {
        // A verified address changes only after the current inbox approves and the new one verifies.
        changeEmail: {
            enabled: true,
            sendChangeEmailConfirmation: async ({ user, newEmail, url }) =>
                emailService.sendEmailChangeConfirmation(user.email, newEmail, url),
        },
    },
    databaseHooks: {
        user: {
            update: {
                // Email changes finish in Better Auth's own route, outside Fastploy's services.
                after: async (user) => userService.publishMemberChanges(user.id),
            },
        },
    },
    emailVerification: {
        // The sign-in form sends the new link itself, with the callback it continues to (login-form.tsx `refusal`).
        sendOnSignIn: false,
        autoSignInAfterVerification: false,
        // The verification email says the link works for an hour.
        expiresIn: 60 * 60,
        sendVerificationEmail: async ({ user, url }) => emailService.sendVerification(user.email, landOnSignIn(url)),
    },
    rateLimit: {
        enabled: true,
        window: 60,
        max: 100,
        customRules: {
            "/sign-in/email": { window: 60, max: 5 },
            "/send-verification-email": { window: 60, max: 3 },
            "/request-password-reset": { window: 60, max: 3 },
            "/reset-password": { window: 60, max: 5 },
            "/change-email": { window: 60, max: 3 },
        },
    },
    advanced: {
        ipAddress: {
            // The same trusted headers as Fastploy's own limits: only cf-connecting-ip in production.
            ipAddressHeaders: clientAddressHeaders(),
        },
    },
    plugins: [
        admin({
            ac: platformAccessControl,
            roles: platformRoles,
            defaultRole: "user",
            adminRoles: ["platform_owner", "platform_operator", "platform_support", "platform_auditor"],
            bannedUserMessage: "This Fastploy account has been suspended. Contact support.",
        }),
        twoFactor({
            issuer: "Fastploy",
        }),
        // Password changes and resets; registration runs its own check.
        haveIBeenPwned({ customPasswordCompromisedMessage: COMPROMISED_PASSWORD_MESSAGE }),
        organization({
            requireEmailVerificationOnInvitation: requireEmailVerification,
            // The invitation email says it works for 48 hours.
            invitationExpiresIn: 48 * 60 * 60,
            // Its stock route deletes the rows that hold Compute, Projects and Apps without tearing down what runs.
            disableOrganizationDeletion: true,
            schema: {
                invitation: { additionalFields: { userGroupId: { type: "string", required: false, input: true } } },
            },
            organizationHooks: {
                afterAddMember: async ({ member }) => membersChanged(member.organizationId),
                afterRemoveMember: async ({ member }) => membersChanged(member.organizationId),
                afterUpdateMemberRole: async ({ member }) => membersChanged(member.organizationId),
                afterRejectInvitation: async ({ invitation }) => membersChanged(invitation.organizationId),
                // A member joins the group they were invited to, or Member when it is gone. The person has joined
                // either way, so a failure here is logged.
                afterAcceptInvitation: async ({ invitation, member }) => {
                    membersChanged(invitation.organizationId);
                    if (member.role !== "member") return;
                    const { organizationId, userGroupId } = invitation;
                    try {
                        const groupId = await userGroupService.invitedGroupId(
                            organizationId,
                            typeof userGroupId === "string" ? userGroupId : null,
                        );
                        await userGroupService.setMemberAccess(organizationId, member.userId, groupId);
                    } catch (error) {
                        console.error(
                            `Couldn't give the member who accepted invitation ${invitation.id} a group:`,
                            error,
                        );
                    }
                },
            },
            sendInvitationEmail: async ({ id, email, organization: invitedOrganization }) => {
                await emailService.sendInvitation(email, invitedOrganization.name, organizationInvitationUrl(id));
            },
        }),
    ],
});

function membersChanged(organizationId: string) {
    liveChanges.publish({ topic: "organization", id: organizationId, kind: "members" });
}
