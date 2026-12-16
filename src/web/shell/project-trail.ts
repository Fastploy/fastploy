import { environmentLabel } from "@/shared/format/environment";
import { type EnvironmentRef, environmentPath, projectPath } from "@/shared/utils/dashboard-paths.utils";
import type { Breadcrumb } from "@/web/lib/states/zustand.states";

/** The breadcrumb trail to an Environment of a Project: Projects, the Project, and always the Environment. */
export function projectTrail({
    projectName,
    environmentName,
    ...environment
}: EnvironmentRef & { projectName: string; environmentName: string }): Breadcrumb[] {
    return [
        { name: "Projects", url: "/projects" },
        { name: projectName, url: projectPath(environment.projectId) },
        { name: environmentLabel(environmentName), url: environmentPath(environment) },
    ];
}
