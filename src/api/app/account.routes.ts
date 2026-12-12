import { APIError } from "better-auth/api";
import { bind } from "@/api/bind";
import { auth } from "@/server/auth/better-auth";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import { isEmailDeliveryEnabled } from "@/server/config/platform-config";
import emailService from "@/server/platform/email.service";
import projectService from "@/server/projects/project.service";
import { accountContracts } from "@/shared/contracts/app/account";
import { ServiceException } from "@/shared/model/service.exception.model";

async function betterAuth<T>(call: () => Promise<T>) {
    try {
        return await call();
    } catch (error) {
        if (error instanceof APIError) throw new ServiceException(error.message);
        throw error;
    }
}

export const accountRoutes = [
    bind(accountContracts.getAccount, async () => ({ emailAvailable: isEmailDeliveryEnabled() })),
    bind(accountContracts.listApiKeys, async ({ identity: { session } }) => {
        const [apiKeys, projects] = await Promise.all([
            restApiKeyService.listByUserId(session.userId, session.organizationId),
            projectService.getReadable(session),
        ]);
        return { apiKeys, projects };
    }),
    bind(accountContracts.saveProfileName, async ({ identity: { session }, body }) => {
        await userService.updateUser(session.userId, { name: body.name });
        return undefined;
    }),
    bind(accountContracts.changePassword, async ({ body, request, setCookie }) => {
        if (body.newPassword !== body.confirmNewPassword) throw new ServiceException("The passwords don't match.");
        if (body.oldPassword === body.newPassword)
            throw new ServiceException("Choose a different password from the current one.");
        // Signing out the other devices replaces this session too, so its new cookie goes back with the answer.
        const { headers } = await betterAuth(() =>
            auth.api.changePassword({
                headers: request.headers,
                body: { currentPassword: body.oldPassword, newPassword: body.newPassword, revokeOtherSessions: true },
                returnHeaders: true,
            }),
        );
        setCookie(headers.getSetCookie());
        return undefined;
    }),
    bind(accountContracts.requestEmailChange, async ({ identity: { session }, body: { newEmail }, request }) => {
        if (!isEmailDeliveryEnabled()) throw new ServiceException("Email changes aren't available yet.");
        if (newEmail === session.email) throw new ServiceException("That's already your email.");
        await emailService.assertConfigured();
        await betterAuth(() =>
            auth.api.changeEmail({ headers: request.headers, body: { newEmail, callbackURL: "/settings/account" } }),
        );
        return { message: `Approve the change from the email sent to ${session.email}, then verify ${newEmail}.` };
    }),
    bind(accountContracts.createApiKey, async ({ identity: { session }, body }) => ({
        rawApiKey: await restApiKeyService.create(session.userId, session.organizationId, {
            name: body.name,
            expiresAt: body.expiresAt ?? null,
            role: body.role,
            projectIds: body.projectIds,
        }),
    })),
    bind(accountContracts.deleteApiKey, async ({ identity: { session }, params, query }) => {
        await restApiKeyService.deleteByIdForUser(
            session.userId,
            session.organizationId,
            params.keyId,
            query.confirmationName,
        );
        return undefined;
    }),
];
