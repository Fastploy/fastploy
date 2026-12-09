import { requiredPublicOrigin } from "../utils/public-origin.utils";

export function organizationInvitationUrl(invitationId: string) {
    return `${requiredPublicOrigin()}/accept-invitation?id=${encodeURIComponent(invitationId)}`;
}
