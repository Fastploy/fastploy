import { bind } from "@/api/bind";
import appSourceOwnershipService from "@/server/apps/app-source-ownership.service";
import environmentService from "@/server/projects/environment.service";
import projectService from "@/server/projects/project.service";
import fileProposalService from "@/server/stacks/file/file-proposal.service";
import fileStackService from "@/server/stacks/file/file-stack.service";
import { stackFilesContracts } from "@/shared/contracts/app/stack-files";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

export const stackFilesRoutes = [
    /** The file can hold secrets, so only people who can change the Stack get its text; the plan never holds values. */
    bind(stackFilesContracts.getStackPage, async ({ identity: { session }, resolved: { stack } }) => {
        if (stack.configurationMode === "IMPORTED")
            return { kind: "imported" as const, projectId: stack.projectId, environmentId: stack.environmentId };
        const canWrite = UserGroupUtils.sessionCanCreateNewAppsForProject(session, stack.projectId);
        const [workspace, project, environmentCount] = await Promise.all([
            fileStackService.workspace(session.organizationId, stack.id, canWrite),
            projectService.getByIdOrUndefined(session.organizationId, stack.projectId),
            environmentService.countForProject(stack.projectId),
        ]);
        return {
            kind: "file" as const,
            stack: workspace,
            projectName: project?.name ?? "Project",
            environmentCount,
            canWrite,
            canDelete: UserGroupUtils.sessionCanDeleteAppsForProject(session, stack.projectId),
        };
    }),
    bind(stackFilesContracts.proposeDriftToFile, ({ identity: { session }, resolved: { stack } }) =>
        fileProposalService.proposeDriftToFile(session.organizationId, stack.id, session.email),
    ),
    bind(stackFilesContracts.setStackSecret, async ({ identity: { session }, resolved: { stack }, body }) => {
        await fileStackService.setMissingSecret(session.organizationId, stack.id, body);
        return undefined;
    }),
    bind(stackFilesContracts.exportEnvironmentToRepository, async ({ identity: { session }, params, body }) => {
        const { environmentId, ...repository } = body;
        const environment = await environmentService.getByIdForOrganization(session.organizationId, environmentId);
        if (environment?.projectId !== params.projectId) throw new ApiNotFoundException();
        return fileProposalService.exportEnvironmentToRepository(
            session.organizationId,
            environment.id,
            repository,
            session.email,
        );
    }),
    bind(stackFilesContracts.overrideFileFields, async ({ params, body }) => {
        await appSourceOwnershipService.override(params.appId, body.fields);
        return undefined;
    }),
    bind(stackFilesContracts.proposeFileChanges, ({ identity: { session }, params, body }) =>
        fileProposalService.proposeFileChanges(session.organizationId, params.appId, body, session.email),
    ),
];
