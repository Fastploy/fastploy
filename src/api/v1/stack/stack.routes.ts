import { authorize as authorizeAccess, authorizeServiceDeletion } from "@/api/authorize";
import { bind } from "@/api/bind";
import appSourceOwnershipService from "@/server/apps/app-source-ownership.service";
import githubAppService from "@/server/connections/github-app.service";
import environmentService from "@/server/projects/environment.service";
import environmentPreviewService from "@/server/stacks/file/environment-preview.service";
import fileExportService from "@/server/stacks/file/file-export.service";
import fileProposalService from "@/server/stacks/file/file-proposal.service";
import fileStackService from "@/server/stacks/file/file-stack.service";
import {
    ensureKeyScope,
    ensureOrgAdmin,
    type KeyRole,
    type RequesterIdentity,
} from "@/server/utils/shared-authorization.utils";
import { stackContracts } from "@/shared/contracts/v1/stack";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";

/** Changing it needs the access that creates Apps, since applying a plan creates and changes Apps. */
async function requireStack(identity: RequesterIdentity, stackId: string, role: KeyRole) {
    const stack = await fileStackOf(identity, stackId);
    await authorize(identity, stack, role);
    return stack;
}

async function fileStackOf(identity: RequesterIdentity, stackId: string) {
    const stack = await fileStackService.getStack(identity.session.organizationId, stackId).catch(() => null);
    if (!stack) throw new ApiNotFoundException();
    return stack;
}

const STACK_LEVEL = { READ: "read", DEPLOY: "deploy", FULL: "write" } as const;

async function authorize(
    identity: RequesterIdentity,
    target: { projectId: string; environmentId: string },
    role: KeyRole,
) {
    const access = { kind: "resource", resource: "stack", param: "stackId", level: STACK_LEVEL[role] } as const;
    await authorizeAccess(identity, access, target);
}

const authorOf = (identity: RequesterIdentity) =>
    identity.type === "apiKey" ? `${identity.session.email} (REST API)` : identity.session.email;

async function requireRepository(
    organizationId: string,
    { owner, name }: { owner: string; name: string },
    then: string,
) {
    const repository = await githubAppService.findRepository(organizationId, owner, name);
    if (!repository)
        throw new ServiceException(
            `Fastploy's GitHub App cannot reach ${owner}/${name}. Install it on that repository in Settings > Integrations${then}.`,
        );
    return repository;
}

const REASON_TRIGGERS = { rollback: "ROLLBACK", promote: "PROMOTE" } as const;

export const stackRoutes = [
    bind(stackContracts.getRepository, async ({ query, identity }) => {
        ensureOrgAdmin(identity);
        ensureKeyScope(identity, "FULL");
        const { organizationId } = identity.session;
        const { defaultBranch } = await requireRepository(organizationId, query, ", then link again");
        return { defaultBranch };
    }),
    bind(stackContracts.linkStack, async ({ body, identity }) => {
        const organizationId = identity.session.organizationId;
        const environment = await environmentService.getByIdForOrganization(organizationId, body.environmentId);
        if (!environment) throw new ApiNotFoundException();
        await authorize(identity, { projectId: environment.projectId, environmentId: environment.id }, "FULL");
        const repository = await requireRepository(organizationId, body.repository, ", then link again");
        const { defaultBranch, ...selection } = repository;
        const stack = await fileStackService.link(organizationId, {
            ...selection,
            projectId: environment.projectId,
            environmentId: environment.id,
            gitBranch: body.branch ?? defaultBranch,
            sourcePath: body.path,
            autoDeploy: body.autoDeploy,
        });
        return fileStackService.summary(organizationId, stack.id);
    }),
    bind(stackContracts.getEnvironmentStack, async ({ params, identity }) => {
        const stack = await fileStackService.forEnvironment(identity.session.organizationId, params.environmentId);
        if (!stack) throw new ApiNotFoundException();
        return fileStackService.summary(identity.session.organizationId, stack.id);
    }),
    bind(stackContracts.unlinkStack, async ({ params, identity }) => {
        const stack = await fileStackOf(identity, params.stackId);
        await fileStackService.unlink(identity.session.organizationId, stack.id);
        return undefined;
    }),
    bind(stackContracts.setStackSettings, async ({ params, body, identity }) => {
        const stack = await fileStackOf(identity, params.stackId);
        const organizationId = identity.session.organizationId;
        await fileStackService.setDeployMode(organizationId, stack.id, body.autoDeploy);
        return fileStackService.summary(organizationId, stack.id);
    }),
    bind(stackContracts.getStack, async ({ params, identity }) => {
        const stack = await fileStackOf(identity, params.stackId);
        return fileStackService.summary(identity.session.organizationId, stack.id);
    }),
    bind(stackContracts.setStackPreviews, async ({ params, body, identity }) => {
        const stack = await fileStackOf(identity, params.stackId);
        await environmentPreviewService.setEnabled(identity.session.organizationId, stack.id, body.enabled);
        return fileStackService.summary(identity.session.organizationId, stack.id);
    }),
    bind(stackContracts.planStack, async ({ params, body, identity }) => {
        const stack = await fileStackOf(identity, params.stackId);
        const organizationId = identity.session.organizationId;
        const images = { images: body.images, tag: body.imageTag };
        if (body.file !== undefined) return fileStackService.preview(organizationId, stack.id, body.file, images);
        if (!body.release) return fileStackService.planFromGitHub(organizationId, stack.id, undefined, images);
        const { stackDeploymentId } = body.release;
        const source = await fileStackService.deploymentStatus(organizationId, stackDeploymentId).catch(() => null);
        if (!source) throw new ApiNotFoundException();
        await requireStack(identity, source.stackId, "READ");
        const release = await fileStackService.releaseOf(organizationId, stackDeploymentId, stack.id);
        return fileStackService.planFromGitHub(organizationId, stack.id, release.commitSha, {
            ...images,
            release: release.images,
        });
    }),
    bind(stackContracts.getPlan, async ({ params, identity }) => {
        return fileStackService.getPlan(identity.session.organizationId, params.planId);
    }),
    bind(stackContracts.applyPlan, async ({ params, body, identity, resolved }) => {
        authorizeServiceDeletion(identity, resolved.plan.stack, body.deleteOrphans);
        const plan = await fileStackService.getPlan(identity.session.organizationId, params.planId);
        return fileStackService.apply(identity.session.organizationId, plan.id, {
            deleteOrphans: body.deleteOrphans,
            idempotencyKey: body.idempotencyKey,
            trigger: body.reason ? REASON_TRIGGERS[body.reason] : identity.type === "apiKey" ? "CLI" : "MANUAL",
        });
    }),
    bind(stackContracts.getStackDeployment, async ({ params, identity }) => {
        const status = await fileStackService.deploymentStatus(identity.session.organizationId, params.deploymentId);
        await fileStackOf(identity, status.stackId);
        return status;
    }),
    bind(stackContracts.listStackDeployments, async ({ params, query, identity }) => {
        const stack = await fileStackOf(identity, params.stackId);
        return fileStackService.deployments(identity.session.organizationId, stack.id, query);
    }),
    bind(stackContracts.overrideFileFields, async ({ body, resolved }) => {
        const { app } = resolved;
        return { overriddenFields: await appSourceOwnershipService.override(app.id, body.fields) };
    }),
    bind(stackContracts.proposeAppFileChanges, async ({ body, identity, resolved }) => {
        const { app } = resolved;
        return fileProposalService.proposeFileChanges(
            identity.session.organizationId,
            app.id,
            body,
            authorOf(identity),
        );
    }),
    bind(stackContracts.proposeStackDrift, async ({ params, identity }) => {
        const stack = await fileStackOf(identity, params.stackId);
        return fileProposalService.proposeDriftToFile(identity.session.organizationId, stack.id, authorOf(identity));
    }),
    bind(stackContracts.setStackSecret, async ({ params, body, identity }) => {
        const stack = await fileStackOf(identity, params.stackId);
        await fileStackService.setMissingSecret(identity.session.organizationId, stack.id, body);
        return undefined;
    }),
    bind(stackContracts.exportEnvironmentPullRequest, async ({ params, body, identity }) => {
        const organizationId = identity.session.organizationId;
        const environment = await environmentService.getByIdForOrganization(organizationId, params.environmentId);
        if (!environment) throw new ApiNotFoundException();
        await authorize(identity, { projectId: environment.projectId, environmentId: environment.id }, "FULL");
        const repository = await requireRepository(organizationId, body.repository, "");
        return fileProposalService.exportEnvironmentToRepository(
            organizationId,
            environment.id,
            repository,
            authorOf(identity),
        );
    }),
    bind(stackContracts.exportEnvironment, async ({ identity, resolved: { environment } }) =>
        fileExportService.export(identity.session.organizationId, environment.id),
    ),
];
