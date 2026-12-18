import type { FilePlan } from "@/shared/model/fastploy-plan.model";
import type { FileStackWorkspaceModel } from "@/shared/model/file-stack.model";

export function createTestPlan(overrides: Partial<FilePlan> = {}): FilePlan {
    return {
        id: "11111111-1111-4111-8111-111111111111",
        stackId: "stack-1",
        environmentId: "env-1",
        commitSha: "0123456789abcdef0123456789abcdef01234567",
        status: "READY",
        issues: [],
        services: [
            { service: "web", action: "update", changes: ["replicas: 1 → 2"] },
            { service: "db", action: "unchanged", changes: [] },
        ],
        missingSecrets: [],
        secretSource: "fastploy",
        createdAt: new Date("2026-09-30T10:00:00Z"),
        ...overrides,
    };
}

export function createTestStack(overrides: Partial<FileStackWorkspaceModel> = {}): FileStackWorkspaceModel {
    return {
        id: "stack-1",
        name: "shop",
        projectId: "project-1",
        environmentId: "env-1",
        environmentName: "Production",
        autoDeploy: false,
        previewsEnabled: false,
        previewPullRequest: null,
        desiredState: "RUNNING",
        lifecycleStatus: "RUNNING",
        lifecycleError: null,
        repository: { owner: "acme", name: "shop", branch: "main", path: "fastploy.yaml" },
        plan: createTestPlan(),
        fileText: "version: 1\nservices:\n  web: { port: 3000 }\n",
        members: [
            {
                id: "member-web",
                serviceName: "web",
                appId: "app-web",
                appName: "web",
                appType: "APP",
                hostname: "shop.example.com",
                image: null,
                runningCommit: "a3f9c21d0e",
                volumes: [],
                managedFields: [],
            },
            {
                id: "member-db",
                serviceName: "db",
                appId: "app-db",
                appName: "db",
                appType: "POSTGRES",
                hostname: null,
                image: "postgres:18",
                runningCommit: null,
                volumes: [{ id: "volume-db", name: "pg-data", size: 20_480 }],
                managedFields: [],
            },
        ],
        deployments: [
            {
                id: "deployment-1",
                status: "DEPLOYED",
                trigger: "GITHUB",
                releaseVersion: 3,
                errorMessage: null,
                createdAt: new Date("2026-09-30T10:05:00Z"),
                apps: [
                    {
                        id: "child-web",
                        appId: "app-web",
                        appName: "web",
                        serviceName: "web",
                        deploymentId: "deployment-web-123456",
                        status: "DEPLOYED",
                        errorMessage: null,
                    },
                ],
            },
        ],
        ...overrides,
    };
}
