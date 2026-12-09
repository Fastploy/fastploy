import { bind } from "@/api/bind";
import projectService from "@/server/projects/project.service";
import { keyReaches } from "@/server/utils/shared-authorization.utils";
import { projectContracts } from "@/shared/contracts/v1/project";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";

export const projectRoutes = [
    bind(projectContracts.listProjects, async ({ identity }) => {
        // A Project being deleted keeps its name for minutes; the CLI finds Projects by name.
        const projects = (await projectService.getAll(identity.session.organizationId)).filter(
            (project) => !project.deletionRequestedAt && keyReaches(identity, { projectId: project.id }),
        );
        if (UserGroupUtils.isAdmin(identity.session)) return projects;
        return projects.filter((project) => UserGroupUtils.sessionHasReadAccessToProject(identity.session, project.id));
    }),
    bind(projectContracts.getProject, async ({ resolved: { project } }) => project),
    bind(projectContracts.saveProject, async ({ body, identity }) => {
        if (body.id) {
            const existing = await projectService.getByIdOrUndefined(identity.session.organizationId, body.id);
            if (!existing) throw new ApiNotFoundException();
            return projectService.rename(identity.session.organizationId, existing.id, body.name);
        }
        if (!body.computeId) throw new ApiNotFoundException();
        return projectService.create(identity.session.organizationId, body.computeId, body.name);
    }),
    bind(projectContracts.deleteProject, async ({ query, identity, resolved: { project } }) => {
        await projectService.deleteById(
            identity.session.organizationId,
            project.id,
            query.confirmationName,
            query.withoutLastBackup,
        );
        return undefined;
    }),
];
