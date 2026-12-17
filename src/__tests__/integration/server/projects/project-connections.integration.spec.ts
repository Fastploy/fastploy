import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import projectConnectionsService from "@/server/projects/project-connections.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");

describe("Project connections", () => {
    const ctx = createPrismaTestContext("project-connections");

    it("reads shared variables, previews, Stack names and imported dependencies, past unreadable variables", async () => {
        const client = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("project-connections");
        const { project, environment } = await createTestProjectAndEnvironment(
            "project-connections",
            organization.id,
            compute.id,
        );
        const preview = await client.environment.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                projectId: project.id,
                computeId: compute.id,
                name: "PR 7",
                slug: "pr-7",
                type: "PREVIEW",
            },
        });
        const create = (name: string, variables: Record<string, string> = {}, environmentId = environment.id) =>
            client.app.create({
                data: {
                    projectId: project.id,
                    environmentId,
                    name,
                    encryptedVariables: EnvVarUtils.encrypt(variables),
                },
            });
        const db = await create("db");
        const cache = await create("cache");
        const queue = await create("queue");
        const api = await create("api", {
            DATABASE_URL: ref("environment.DATABASE_URL"),
            REDIS_URL: "redis://redis:6379",
        });
        const web = await create("web", { API_URL: ref("api.URL") });
        await client.app.create({
            data: { projectId: project.id, environmentId: environment.id, name: "broken", encryptedVariables: "x" },
        });
        await client.app.update({
            where: { id: api.id },
            data: { encryptedPreviewVariables: EnvVarUtils.encrypt({ DATABASE_URL: "postgres://db:5432/preview" }) },
        });
        const previewDb = await create("db", {}, preview.id);
        const previewApi = await create("api", { IGNORED: "postgres://db:5432/app" }, preview.id);
        await client.app.update({ where: { id: previewApi.id }, data: { previewSourceAppId: api.id } });
        await client.environmentVariables.create({
            data: {
                environmentId: environment.id,
                encryptedVariables: EnvVarUtils.encrypt({ DATABASE_URL: `postgres://svc-${db.id}:5432/app` }),
            },
        });
        const stack = await client.stack.create({
            data: {
                name: "compose",
                organizationId: organization.id,
                projectId: project.id,
                environmentId: environment.id,
                configurationMode: "IMPORTED",
            },
        });
        await client.stackMember.createMany({
            data: [
                { stackId: stack.id, appId: cache.id, serviceName: "redis" },
                { stackId: stack.id, appId: queue.id, serviceName: "queue" },
                { stackId: stack.id, appId: web.id, serviceName: "web" },
            ],
        });
        const services = [
            { name: "web", dependsOn: ["queue", "gone"] },
            { name: "queue", dependsOn: [] },
        ];
        await client.stackDraft.create({
            data: {
                stackId: stack.id,
                encryptedSourceYaml: CryptoUtils.encrypt(""),
                encryptedEnvFile: CryptoUtils.encrypt(""),
                encryptedSpec: CryptoUtils.encrypt(JSON.stringify({ services })),
                issuesJson: [],
                sourceContentHash: "hash",
            },
        });

        const connections = await projectConnectionsService.forEnvironments(organization.id, [
            environment.id,
            preview.id,
        ]);

        expect(connections.get(environment.id)).toEqual([
            { source: api.id, target: cache.id, variables: ["REDIS_URL"] },
            { source: api.id, target: db.id, variables: ["DATABASE_URL"] },
            { source: web.id, target: api.id, variables: ["API_URL"] },
            { source: web.id, target: queue.id, variables: [] },
        ]);
        // A preview delivers its App's Preview variables, not its own.
        expect(connections.get(preview.id)).toEqual([
            { source: previewApi.id, target: previewDb.id, variables: ["DATABASE_URL"] },
        ]);

        const other = await createTestOrganizationAndCompute("project-connections");
        expect(await projectConnectionsService.forEnvironments(other.organization.id, [environment.id])).toEqual(
            new Map([[environment.id, []]]),
        );
        expect(await projectConnectionsService.forEnvironments(organization.id, [])).toEqual(new Map());
    });
});
