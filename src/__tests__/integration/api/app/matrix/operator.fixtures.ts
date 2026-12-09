import type { operatorContracts } from "@/shared/contracts/app/operator";
import type { operatorChangeContracts } from "@/shared/contracts/app/operator-changes";
import type { Fixture, OrganizationIds } from "./matrix.utils";

/** An ID the operator routes take as a UUID; they reach every Organization, so it need not be Organization A's. */
const ID = "5c0b8a52-6f1e-4c9a-9a51-0d6f8f6b2c11";
const reason = { reason: "Requested by the customer" };

export function operatorFixtures({ organizationId }: OrganizationIds) {
    return {
        getOperatorOverview: {},
        listOperatorOrganizations: {},
        getOperatorOrganization: { params: { organizationId } },
        listOperatorUsers: {},
        getOperatorUser: { params: { userId: "user-1" } },
        listOperatorComputes: {},
        listOperatorOperations: {},
        listOperatorAudit: {},
        getOperatorHealth: {},
        getOperatorTeam: {},
        getOperatorMaintenance: {},
        listOperatorDependencies: {},
        getOperatorSettings: {},
        getPlatformClaim: {},
        confirmOperatorChange: { body: { code: "123456", change: { action: "setUserBan", target: "user-1" } } },
        hasOperatorConfirmation: { query: { action: "setUserBan", target: "user-1" } },
        setOrganizationStatus: { params: { organizationId }, body: { status: "SUSPENDED", ...reason } },
        setUserBan: { params: { userId: "user-1" }, body: { banned: true, ...reason } },
        revokeUserSessions: { params: { userId: "user-1" }, body: reason },
        setUserEmailVerified: { params: { userId: "user-1" }, body: { verified: true, ...reason } },
        resetUserTwoFactor: { params: { userId: "user-1" }, body: reason },
        sendUserPasswordReset: { params: { userId: "user-1" }, body: reason },
        deleteUserAccount: { params: { userId: "user-1" }, body: { confirmationEmail: "a@example.com", ...reason } },
        setOrganizationMemberRole: { params: { memberId: "member-1" }, body: { role: "admin", ...reason } },
        removeOrganizationMember: { params: { memberId: "member-1" }, body: reason },
        setPlatformRole: { params: { userId: "user-1" }, body: { role: "platform_support", ...reason } },
        invitePlatformMember: { body: { email: "new@example.com", role: "platform_support" } },
        revokePlatformInvitation: { params: { invitationId: ID }, body: reason },
        runPlatformTask: { params: { task: "updateRegistry" }, body: { organizationId, ...reason } },
        setOpenApiSpecEnabled: { body: { enabled: true, ...reason } },
        checkDependencies: {},
        claimPlatform: { body: { token: "t".repeat(43) } },
        acceptPlatformInvitation: { body: { token: "t".repeat(43) } },
    } satisfies Record<keyof typeof operatorContracts | keyof typeof operatorChangeContracts, Fixture>;
}
