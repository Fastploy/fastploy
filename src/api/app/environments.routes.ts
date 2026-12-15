import { bind } from "@/api/bind";
import zeeliVaultInstallationService from "@/server/connections/zeeli-vault-installation.service";
import zeeliVaultLinkService from "@/server/connections/zeeli-vault-link.service";
import environmentService from "@/server/projects/environment.service";
import environmentCopyService from "@/server/projects/environment-copy.service";
import projectService from "@/server/projects/project.service";
import { environmentsContracts } from "@/shared/contracts/app/environments";

export const environmentsRoutes = [
    bind(
        environmentsContracts.createEnvironment,
        async ({ identity: { session }, body: { projectId, copyFromEnvironmentId, ...input } }) => {
            await projectService.getById(session.organizationId, projectId);
            if (copyFromEnvironmentId)
                return environmentCopyService.duplicate(
                    session.organizationId,
                    projectId,
                    copyFromEnvironmentId,
                    input,
                );
            return environmentService.create(session.organizationId, projectId, input);
        },
    ),
    bind(environmentsContracts.setEnvironmentProtection, async ({ resolved: { environment }, body }) => {
        await environmentService.setProtection(environment.organizationId, environment.id, body.protected);
        return { protected: body.protected };
    }),
    bind(environmentsContracts.deleteEnvironment, async ({ resolved: { environment }, query }) => {
        await environmentService.delete(environment.organizationId, environment.id, query.confirmationName);
        return undefined;
    }),
    bind(environmentsContracts.getSharedVariables, async ({ resolved: { environment } }) => ({
        variables: await environmentService.getSharedVariables(environment.organizationId, environment.id),
    })),
    bind(environmentsContracts.saveSharedVariables, async ({ resolved: { environment }, body }) => {
        await environmentService.saveSharedVariables(environment.organizationId, environment.id, body.variables);
        return undefined;
    }),
    bind(environmentsContracts.connectZeeliVault, async ({ identity: { session }, resolved: { environment } }) => ({
        url: await zeeliVaultLinkService.startConnect(session, environment.id),
    })),
    bind(environmentsContracts.getZeeliVaultChoices, async ({ identity: { session } }) => ({
        choices: await zeeliVaultInstallationService.choices(session.organizationId),
    })),
    bind(environmentsContracts.linkZeeliVault, ({ identity: { session }, resolved: { environment }, body }) =>
        zeeliVaultInstallationService.linkEnvironment(session, environment.id, body),
    ),
    bind(environmentsContracts.disconnectZeeliVault, async ({ resolved: { environment } }) => {
        const { vaultError } = await zeeliVaultLinkService.disconnect(environment.organizationId, environment.id);
        return { vaultError: vaultError ?? null };
    }),
    bind(environmentsContracts.setZeeliVaultAutoDeploy, async ({ resolved: { environment }, body }) => {
        await zeeliVaultLinkService.setAutoDeploy(environment.organizationId, environment.id, body.autoDeploy);
        return { autoDeploy: body.autoDeploy };
    }),
];
