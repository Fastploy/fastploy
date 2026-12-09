import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { createTestApp } from "./app-test.utils";

/**
 * Remote addresses the git integration spec serves from a local bare repository, which its Git configuration puts in
 * their place (`url.<base>.insteadOf`): the spec reaches no network.
 */
export const GitTestRepositories = {
    publicHttpsUrl: "https://git.example.test/acme/example-node-app.git",
    privateSshUrl: "git@git.example.test:acme/example-node-app.git",
    branch: "main",
} as const;

export function createGitApp(input: Pick<AppExecutionModel, "id" | "sourceType" | "gitUrl">): AppExecutionModel {
    const app = createTestApp({
        id: input.id,
        name: input.id,
        appType: "APP",
        projectId: "proj-git-service-integration",
        environmentId: "env-git-service-integration",
        sourceType: input.sourceType,
        buildMethod: "AUTOMATIC",
        gitUrl: input.gitUrl,
        gitBranch: GitTestRepositories.branch,
        dockerfilePath: "./Dockerfile",
        project: {
            id: "proj-git-service-integration",
            name: "Git Service Integration",
            organizationId: "organization-git-service-integration",
            createdAt: new Date(),
            updatedAt: new Date(),
        },
    });
    app.environment.id = "env-git-service-integration";
    app.environment.projectId = app.projectId;
    app.environment.computeId = "compute-git-service-integration";
    app.environment.organizationId = app.project.organizationId;
    app.environment.compute.id = app.environment.computeId;
    app.environment.compute.organizationId = app.project.organizationId;
    return app;
}
