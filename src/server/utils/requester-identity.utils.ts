import restApiKeyService from "../auth/rest-api-key.service";
import userGroupService from "../auth/user-group.service";
import { noteLogContext } from "./log-context.utils";
import type { KeyRole, RequesterIdentity } from "./shared-authorization.utils";

/** `userAgent` is recorded as the key's last client. */
export async function getIdentityFromApiKeyHeader(
    authorizationHeader: string | null,
    userAgent?: string | null,
): Promise<RequesterIdentity | null> {
    if (!authorizationHeader?.startsWith("Bearer ")) {
        return null;
    }

    const rawApiKey = authorizationHeader.slice("Bearer ".length).trim();
    if (!rawApiKey) {
        return null;
    }

    const apiKeyRecord = await restApiKeyService.resolveUserByRawApiKey(rawApiKey, userAgent);
    if (!apiKeyRecord || apiKeyRecord.user.banned || apiKeyRecord.user.deletedAt) {
        return null;
    }

    const member = apiKeyRecord.user.members.find(
        (candidate) => candidate.organizationId === apiKeyRecord.organizationId,
    );
    if (member?.organization.platformStatus !== "ACTIVE") {
        return null;
    }

    const userGroup = await userGroupService.getRoleByUserMail(apiKeyRecord.user.email, apiKeyRecord.organizationId);
    noteLogContext({ organizationId: apiKeyRecord.organizationId });

    return {
        type: "apiKey",
        keyId: apiKeyRecord.id,
        session: {
            userId: apiKeyRecord.user.id,
            email: apiKeyRecord.user.email,
            organizationId: apiKeyRecord.organizationId,
            organizationRole: member.role,
            platformRole: apiKeyRecord.user.role === "user" ? undefined : apiKeyRecord.user.role,
            userGroup: userGroup ?? undefined,
        },
        scope: {
            role: apiKeyRecord.role as KeyRole,
            projectIds: apiKeyRecord.projectIds,
            environmentIds: apiKeyRecord.environmentIds,
        },
        ...(userAgent?.startsWith("fastploy-cli/") ? { cli: true as const } : {}),
    };
}
