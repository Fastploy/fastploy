import { bind } from "@/api/bind";
import dataAccess from "@/server/adapters/db.client";
import variableRequestService from "@/server/apps/variable-request.service";
import githubAppService from "@/server/connections/github-app.service";
import composeAdapterService from "@/server/stacks/compose-adapter.service";
import environmentPreviewService from "@/server/stacks/file/environment-preview.service";
import fileStackService from "@/server/stacks/file/file-stack.service";
import stackService from "@/server/stacks/stack.service";
import stackLifecycleService from "@/server/stacks/stack-lifecycle.service";
import { stacksContracts } from "@/shared/contracts/app/stacks";
import { ServiceException } from "@/shared/model/service.exception.model";

const selectionOf = <
    Q extends {
        githubAppInstallationId: string;
        githubRepositoryId: string;
        githubRepositoryOwner: string;
        githubRepositoryName: string;
    },
>({
    githubAppInstallationId,
    githubRepositoryId,
    githubRepositoryOwner,
    githubRepositoryName,
}: Q) => ({
    githubAppInstallationId,
    githubRepositoryId,
    githubRepositoryOwner,
    githubRepositoryName,
});

export const stacksRoutes = [
    bind(stacksContracts.listStackBranches, ({ identity: { session }, query }) =>
        githubAppService.listBranches(session.organizationId, selectionOf(query)),
    ),
    bind(stacksContracts.findStackComposeFiles, ({ identity: { session }, query }) =>
        githubAppService.findComposeFiles(session.organizationId, selectionOf(query), query.branch),
    ),
    bind(stacksContracts.readStackComposeFile, ({ identity: { session }, query }) =>
        githubAppService.readRepositoryFile(session.organizationId, selectionOf(query), query.branch, query.path),
    ),
    bind(stacksContracts.analyzeStackDraft, ({ body }) =>
        composeAdapterService.analyze(body.name, body.sourceYaml, body.envFile),
    ),
    bind(stacksContracts.importCompose, async ({ identity: { session }, params, body }) => {
        const draft = { ...body.draft, projectId: params.projectId };
        const result = await stackService.importCompose(session.organizationId, draft, body.importId);
        const failures = await stackService.publishServices(
            session.organizationId,
            result.stackId,
            draft.name,
            body.publicServices,
        );
        return {
            ...result,
            notes: failures.map(
                ({ serviceName, reason }) => `No generated domain for ${serviceName}: ${reason.replace(/\.$/, "")}`,
            ),
        };
    }),
    bind(stacksContracts.linkFileStack, async ({ identity: { session }, params, body }) => {
        const stack = await fileStackService.link(session.organizationId, { ...body, projectId: params.projectId });
        try {
            await fileStackService.planFromGitHub(session.organizationId, stack.id);
        } catch (error) {
            await fileStackService.unlink(session.organizationId, stack.id);
            throw error;
        }
        return { stackId: stack.id };
    }),
    bind(stacksContracts.deployStack, async ({ resolved: { stack } }) => {
        await stackService.createReleaseAndDeploy(stack.organizationId, stack.id);
        return undefined;
    }),
    bind(stacksContracts.retryStackDeployment, async ({ identity: { session }, params }) => {
        await stackService.retryDeployment(session.organizationId, params.deploymentId);
        return undefined;
    }),
    bind(stacksContracts.planStack, async ({ resolved: { stack } }) => {
        await fileStackService.planFromGitHub(stack.organizationId, stack.id);
        return undefined;
    }),
    bind(stacksContracts.applyStackPlan, async ({ identity: { session }, params, body }) => {
        const { waitingForSecrets } = await fileStackService.apply(session.organizationId, params.planId, {
            deleteOrphans: body.deleteOrphans,
        });
        return { waitingForSecrets };
    }),
    bind(stacksContracts.requestStackSecrets, async ({ identity: { session }, resolved: { stack }, body }) => {
        const member = await dataAccess.client.stackMember.findFirst({
            where: { stackId: stack.id, appId: body.appId },
            select: { appId: true },
        });
        if (!member) throw new ServiceException("App not found in this Stack.");
        const request = await variableRequestService.create(stack.organizationId, session.userId, {
            appId: member.appId,
            names: body.names,
            preview: false,
            note: "Secrets for fastploy.yaml",
        });
        return { id: request.id };
    }),
    bind(stacksContracts.setStackDeployMode, async ({ resolved: { stack }, body }) => {
        await fileStackService.setDeployMode(stack.organizationId, stack.id, body.automatic);
        return undefined;
    }),
    bind(stacksContracts.setStackPreviews, async ({ resolved: { stack }, body }) => {
        await environmentPreviewService.setEnabled(stack.organizationId, stack.id, body.enabled);
        return undefined;
    }),
    bind(stacksContracts.unlinkStack, async ({ resolved: { stack } }) => {
        await fileStackService.unlink(stack.organizationId, stack.id);
        return undefined;
    }),
    bind(stacksContracts.stopStack, async ({ resolved: { stack } }) => {
        await stackLifecycleService.stop(stack.organizationId, stack.id);
        return undefined;
    }),
    bind(stacksContracts.startStack, async ({ resolved: { stack } }) => {
        await stackLifecycleService.start(stack.organizationId, stack.id);
        return undefined;
    }),
    bind(stacksContracts.restartStack, async ({ resolved: { stack } }) => {
        await stackLifecycleService.restart(stack.organizationId, stack.id);
        return undefined;
    }),
    bind(stacksContracts.deleteStack, async ({ resolved: { stack }, query }) => {
        await stackLifecycleService.delete(stack.organizationId, stack.id, query.confirmationName);
        return undefined;
    }),
];
