import type { accountContracts } from "@/shared/contracts/app/account";
import type { connectionContracts } from "@/shared/contracts/app/connections";
import type { integrationContracts } from "@/shared/contracts/app/integrations";
import type { notificationContracts } from "@/shared/contracts/app/notifications";
import type { teamContracts } from "@/shared/contracts/app/team";
import type { Fixture, OrganizationIds } from "./matrix.utils";

type Contracts = typeof accountContracts &
    typeof connectionContracts &
    typeof integrationContracts &
    typeof notificationContracts &
    typeof teamContracts;

const password = "matrix-password-1";

export function settingsFixtures(ids: OrganizationIds) {
    const connectionId = { params: { connectionId: ids.gitConnectionId } };
    const webhook = { params: { webhookId: ids.notificationWebhookId } };
    const invitation = { params: { invitationId: ids.invitationId } };
    return {
        getAccount: {},
        listApiKeys: {},
        saveProfileName: { body: { name: "Owner" } },
        changePassword: { body: { oldPassword: "old", newPassword: password, confirmNewPassword: password } },
        requestEmailChange: { body: { newEmail: "new@example.com" } },
        createApiKey: { body: { name: "CI", expiresAt: null } },
        deleteApiKey: { params: { keyId: ids.restApiKeyId }, query: { confirmationName: "settings" } },

        saveGitConnection: { body: { name: "GitLab", provider: "GITLAB", host: "gitlab.com" } },
        deleteGitConnection: connectionId,
        getGitHubInstallUrl: {},
        saveRegistryConnection: { body: { name: "GHCR", provider: "GHCR", registryHost: "ghcr.io" } },
        deleteRegistryConnection: { params: { connectionId: ids.registryConnectionId } },
        listRegistryConnectionChoices: {},
        listRegistryRepositories: { query: { connectionId: ids.registryConnectionId } },
        listImageTags: { query: { image: "ghcr.io/acme/web" } },
        inspectImage: { query: { image: "nginx" } },
        saveStorageConnection: {
            body: {
                name: "Backups",
                endpoint: "s3.example.com",
                bucketName: "backups",
                region: "eu-1",
                accessKeyId: "",
                secretKey: "",
            },
        },
        deleteStorageConnection: { params: { connectionId: ids.storageConnectionId } },
        createR2Bucket: { body: { accountId: "account", bucketName: "acme-backups" } },
        saveR2StorageConnection: {
            body: { accountId: "account", bucketName: "acme-backups", name: "R2", token: "t".repeat(40) },
        },

        getIntegrations: {},
        getCloudflare: {},
        getZeeliVault: {},
        refreshGitHubInstallations: {},
        removeGitHubInstallation: { body: { id: "installation" } },
        startCloudflareConnect: { body: {} },
        disconnectCloudflare: { body: { connectionId: "connection" } },
        startZeeliVaultInstall: {},
        disconnectZeeliVaultInstallation: {},

        getNotifications: {},
        saveNotificationWebhook: {
            body: { name: "Ops", url: "https://hooks.example.com/x", events: ["alerts"], environmentIds: [] },
        },
        deleteNotificationWebhook: webhook,
        sendTestNotification: webhook,
        revealWebhookSigningSecret: webhook,
        saveAlertEmailSettings: { body: { organization: true, me: true } },
        saveUsageAlertRules: { body: { rules: [] } },

        getTeam: {},
        saveMember: { body: { email: "invited@example.com", access: "admin" } },
        setMembersAccess: { body: { userIds: ["user"], access: "admin" } },
        removeMember: { params: { memberId: ids.memberId } },
        saveGroup: { body: { name: "Ops" } },
        deleteGroup: { params: { groupId: ids.userGroupId } },
        revokeInvitation: invitation,
        resendInvitation: invitation,
    } satisfies Record<keyof Contracts, Fixture>;
}
