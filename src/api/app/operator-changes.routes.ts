import { bind } from "@/api/bind";
import userSessionService from "@/server/auth/user-session.service";
import { hasActiveConfirmation } from "@/server/platform/operator-confirmation.utils";
import { stepUpCookie } from "@/server/platform/operator-step-up-cookie.utils";
import platformBootstrapService from "@/server/platform/platform-bootstrap.service";
import platformOperatorService from "@/server/platform/platform-operator.service";
import { requestContext } from "@/server/platform/platform-request.utils";
import platformSettingsTaskService from "@/server/platform/platform-settings-task.service";
import platformStepUpService from "@/server/platform/platform-step-up.service";
import upstreamReleaseService from "@/server/platform/upstream-release.service";
import { requiredPublicOrigin } from "@/server/utils/public-origin.utils";
import { operatorChangeContracts as contracts } from "@/shared/contracts/app/operator-changes";
import type { AuthenticatedIdentity } from "@/shared/model/platform-session.model";
import { ApiUnauthorizedException } from "@/shared/model/service.exception.model";

async function personOf(request: Request): Promise<AuthenticatedIdentity> {
    const person = await userSessionService.getIdentityFromHeaders(request.headers);
    if (!person) throw new ApiUnauthorizedException();
    return person;
}

const DONE = {};

export const operatorChangeRoutes = [
    bind(contracts.confirmOperatorChange, async ({ operator, body, request, setCookie }) => {
        const grant = await platformStepUpService.issue(
            operator,
            body.code,
            body.change,
            request.headers,
            requestContext(request.headers),
        );
        setCookie([stepUpCookie(grant, request.url)]);
        return DONE;
    }),
    bind(contracts.hasOperatorConfirmation, async ({ operator, query, request }) => ({
        active: await hasActiveConfirmation(operator, query, request.headers),
    })),
    bind(contracts.setOrganizationStatus, async ({ operator, confirmation, params, body }) => {
        await platformOperatorService.setOrganizationStatus(
            operator,
            params.organizationId,
            body.status,
            body.reason,
            confirmation,
        );
        return DONE;
    }),
    bind(contracts.setUserBan, async ({ operator, confirmation, params, body }) => {
        await platformOperatorService.setUserBan(operator, params.userId, body.banned, body.reason, confirmation);
        return DONE;
    }),
    bind(contracts.revokeUserSessions, async ({ operator, confirmation, params, body }) => ({
        count: await platformOperatorService.revokeUserSessions(operator, params.userId, body.reason, confirmation),
    })),
    bind(contracts.setUserEmailVerified, async ({ operator, confirmation, params, body }) => {
        await platformOperatorService.setUserEmailVerified(
            operator,
            params.userId,
            body.verified,
            body.reason,
            confirmation,
        );
        return DONE;
    }),
    bind(contracts.resetUserTwoFactor, async ({ operator, confirmation, params, body }) => {
        await platformOperatorService.resetUserTwoFactor(operator, params.userId, body.reason, confirmation);
        return DONE;
    }),
    bind(contracts.sendUserPasswordReset, async ({ operator, confirmation, params, body }) => {
        await platformOperatorService.sendPasswordReset(operator, params.userId, body.reason, confirmation);
        return DONE;
    }),
    bind(contracts.deleteUserAccount, async ({ operator, confirmation, params, body }) => {
        await platformOperatorService.deleteUserAccount(
            operator,
            params.userId,
            body.confirmationEmail,
            body.reason,
            confirmation,
        );
        return DONE;
    }),
    bind(contracts.setOrganizationMemberRole, async ({ operator, confirmation, params, body }) => {
        await platformOperatorService.setOrganizationMemberRole(
            operator,
            params.memberId,
            body.role,
            body.reason,
            confirmation,
        );
        return DONE;
    }),
    bind(contracts.removeOrganizationMember, async ({ operator, confirmation, params, body }) => {
        await platformOperatorService.removeOrganizationMember(operator, params.memberId, body.reason, confirmation);
        return DONE;
    }),
    bind(contracts.setPlatformRole, async ({ operator, confirmation, params, body }) => {
        await platformOperatorService.setPlatformRole(operator, params.userId, body.role, body.reason, confirmation);
        return DONE;
    }),
    bind(contracts.invitePlatformMember, async ({ operator, confirmation, body }) => {
        // The link is absolute, so without a public URL there is no invitation to create.
        const publicUrl = requiredPublicOrigin();
        const { invitation, token } = await platformOperatorService.invitePlatformMember(
            operator,
            body.email,
            body.role,
            confirmation,
        );
        return {
            invitationId: invitation.id,
            url: `${publicUrl}/operator/accept-invitation#token=${encodeURIComponent(token)}`,
        };
    }),
    bind(contracts.revokePlatformInvitation, async ({ operator, confirmation, params, body }) => {
        await platformOperatorService.revokePlatformInvitation(
            operator,
            params.invitationId,
            body.reason,
            confirmation,
        );
        return DONE;
    }),
    bind(contracts.runPlatformTask, async ({ operator, confirmation, params, body }) => ({
        message: await platformSettingsTaskService.runTask(operator, confirmation, params.task, body),
    })),
    bind(contracts.setOpenApiSpecEnabled, async ({ operator, confirmation, body }) => ({
        message: await platformSettingsTaskService.setOpenApiSpecEnabled(
            operator,
            confirmation,
            body.enabled,
            body.reason,
        ),
    })),
    bind(contracts.checkDependencies, async ({ operator }) => {
        await upstreamReleaseService.checkNow(operator);
        return DONE;
    }),
    bind(contracts.claimPlatform, async ({ body, request }) => {
        await platformBootstrapService.claim(await personOf(request), body.token, requestContext(request.headers));
        return DONE;
    }),
    bind(contracts.acceptPlatformInvitation, async ({ body, request }) => {
        await platformOperatorService.acceptInvitation(
            await personOf(request),
            body.token,
            requestContext(request.headers),
        );
        return DONE;
    }),
];
