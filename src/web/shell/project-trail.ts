import { environmentLabel } from "@/shared/format/environment";
import { type EnvironmentRef, environmentPath, projectPath } from "@/shared/utils/dashboard-paths.utils";
import type { Breadcrumb } from "@/web/lib/states/zustand.states";

/**
 * The breadcrumb trail to an Environment of a Project: Projects, the Project, and always the Environment, as a compact
 * chip while it is the Project's only one.
 */
export function projectTrail({
    projectName,
    environmentName,
    environmentCount,
    ...environment
}: EnvironmentRef & { projectName: string; environmentName: string; environmentCount: number }): Breadcrumb[] {
    return [
        { name: "Projects", url: "/projects" },
        { name: projectName, url: projectPath(environment.projectId) },
        { name: environmentLabel(environmentName), url: environmentPath(environment), chip: environmentCount === 1 },
    ];
}
