import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import githubAppAdapter from "@/server/adapters/github-app.adapter";
import computeStorageUsageService from "@/server/compute/compute-storage-usage.service";
import cloudflareConnectionService from "@/server/connections/cloudflare-connection.service";
import containerRegistryConnectionService from "@/server/connections/container-registry-connection.service";
import fastployBackupsService from "@/server/connections/fastploy-backups.service";
import gitConnectionService from "@/server/connections/git-connection.service";
import githubInstallationService from "@/server/connections/github-installation.service";
import objectStorageConnectionService from "@/server/connections/object-storage-connection.service";
import zeeliVaultInstallationService from "@/server/connections/zeeli-vault-installation.service";
import { integrationContracts } from "@/shared/contracts/app/integrations";

export const integrationRoutes = [
    bind(integrationContracts.getIntegrations, async ({ identity: { session } }) => {
        const { organizationId } = session;
        const [
            organization,
            gitConnections,
            githubInstallations,
            registryConnections,
            storageConnections,
            usage,
            computeStorage,
        ] = await Promise.all([
            dataAccess.client.organization.findUniqueOrThrow({
                where: { id: organizationId },
                select: { slug: true },
            }),
            gitConnectionService.getAll(organizationId),
            githubInstallationService.getSnapshot(organizationId),
            containerRegistryConnectionService.getAll(organizationId),
            objectStorageConnectionService.getAll(organizationId),
            fastployBackupsService.available() ? fastployBackupsService.usage(organizationId) : undefined,
            computeStorageUsageService.forOrganization(organizationId),
        ]);
        return {
            backupBucket: `${organization.slug}-backups`.slice(0, 63),
            cloudflareAvailable: cloudflareConnectionService.isAvailable(),
            githubConfigured: githubAppAdapter.isConfigured(),
            githubInstallations,
            gitConnections,
            registryConnections,
            storageConnections,
            backupsUsage: usage,
            computeStorage: computeStorage.map(({ computeName, storageConnectionId, imagesBytes, walBytes }) => ({
                computeName,
                storageConnectionId,
                imagesBytes,
                walBytes,
            })),
        };
    }),
    bind(integrationContracts.getCloudflare, ({ identity: { session } }) =>
        cloudflareConnectionService.getView(session.organizationId),
    ),
    bind(integrationContracts.getZeeliVault, ({ identity: { session } }) =>
        zeeliVaultInstallationService.getView(session.organizationId),
    ),
    bind(integrationContracts.refreshGitHubInstallations, ({ identity: { session } }) =>
        githubInstallationService.refresh(session.organizationId),
    ),
    bind(integrationContracts.removeGitHubInstallation, async ({ identity: { session }, body }) => {
        await githubInstallationService.remove(session.organizationId, body.id);
        return undefined;
    }),
    bind(integrationContracts.startCloudflareConnect, async ({ identity: { session }, body }) => ({
        url: await cloudflareConnectionService.startConnect(session, body.returnTo),
    })),
    bind(integrationContracts.disconnectCloudflare, async ({ identity: { session }, body }) => {
        if (body.accountId)
            await cloudflareConnectionService.disconnectAccount(
                session.organizationId,
                body.connectionId,
                body.accountId,
            );
        else await cloudflareConnectionService.disconnect(session.organizationId, body.connectionId);
        return undefined;
    }),
    bind(integrationContracts.startZeeliVaultInstall, async ({ identity: { session } }) => ({
        url: await zeeliVaultInstallationService.startInstall(session),
    })),
    bind(integrationContracts.disconnectZeeliVaultInstallation, ({ identity: { session } }) =>
        zeeliVaultInstallationService.disconnect(session.organizationId),
    ),
];
