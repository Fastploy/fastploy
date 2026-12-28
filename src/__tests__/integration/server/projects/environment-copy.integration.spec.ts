import { randomUUID } from "node:crypto";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import environmentCopyService from "@/server/projects/environment-copy.service";
import projectConnectionsService from "@/server/projects/project-connections.service";
import stackService from "@/server/stacks/stack.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({
    default: { run: vi.fn(), reconcile: vi.fn() },
}));

const compose = `services:
  web:
    image: acme/whoami:v1.11.0
    expose: [80]
    depends_on: [db]
  db:
    image: postgres:17
    environment:
      POSTGRES_PASSWORD: private
    expose: [5432]
`;

describe("duplicating an Environment", () => {
    const ctx = createPrismaTestContext("environment-copy");

    async function sourceEnvironment() {
        const client = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("environment-copy");
        const { project, environment } = await createTestProjectAndEnvironment(
            "environment-copy",
            organization.id,
            compute.id,
        );
        const db = await client.app.create({
            data: {
                name: "db",
                appType: "POSTGRES",
                projectId: project.id,
                environmentId: environment.id,
                encryptedVariables: EnvVarUtils.encrypt({ POSTGRES_PASSWORD: "private" }),
                publicDomain: "db-public.fastploy.test",
                deployHookIdHash: "hook-hash",
                liveReplicas: 1,
                appPorts: { create: [{ port: 5432 }] },
                postgresExtensions: ["vector"],
                plannedExtensions: {
                    create: [{ name: "vector", problem: "PostgreSQL refused.", triedAt: new Date() }],
                },
                appVolumes: { create: [{ containerMountPath: "/var/lib/postgresql", size: 2048, state: "READY" }] },
            },
            include: { appVolumes: true },
        });
        const web = await client.app.create({
            data: {
                name: "web",
                projectId: project.id,
                environmentId: environment.id,
                gitBranch: "main",
                autoDeploy: true,
                replicas: 3,
                protection: "PASSWORD",
                networkPolicyPeerAppIds: JSON.stringify([db.id]),
                appPorts: { create: [{ port: 3000 }] },
                appFileMounts: { create: [{ containerMountPath: "/etc/app.conf", content: "encrypted-file" }] },
                cronJobs: { create: [{ name: "cleanup", schedule: "0 * * * *", command: "yarn cleanup" }] },
                appBasicAuths: { create: [{ username: "team", password: "encrypted-password" }] },
                // Shares the database's Volume, so the copy shares the copied database's Volume.
                appVolumes: {
                    create: [
                        {
                            containerMountPath: "/data",
                            size: 2048,
                            sharedVolumeId: db.appVolumes[0]?.id,
                        },
                    ],
                },
                domains: { create: [{ hostname: "web.fastploy.test", port: 3000 }] },
                deployments: {
                    create: [{ id: "deployment-1", forceBuild: false, trigger: "deploy", status: "APPLIED" }],
                },
            },
        });
        // Variables that reach the database by its private names, and one that only looks like one.
        await client.app.update({
            where: { id: web.id },
            data: {
                encryptedVariables: EnvVarUtils.encrypt({
                    DATABASE_URL: `postgres://shop:private@svc-${db.id}:5432/shop`,
                    POOL_HOST: `svc-pgb-${db.id}`,
                    OTHER: `svc-${db.id}-replica`,
                }),
            },
        });
        const stack = await client.stack.create({
            data: {
                organizationId: organization.id,
                projectId: project.id,
                environmentId: environment.id,
                name: "shop",
                configurationMode: "IMPORTED",
                members: { create: [{ serviceName: "web", appId: web.id, managedFields: '["replicas"]' }] },
            },
        });
        await client.environmentVariables.create({
            data: {
                environmentId: environment.id,
                encryptedVariables: EnvVarUtils.encrypt({ WEB_URL: `http://svc-${web.id}:3000` }),
            },
        });
        return { organization, compute, project, environment, db, web, stack };
    }

    it("copies the Apps' settings, variables and parts into a new Environment, without data, domains or history", async () => {
        const client = ctx.getDataAccess().client;
        const source = await sourceEnvironment();

        const copy = await environmentCopyService.duplicate(
            source.organization.id,
            source.project.id,
            source.environment.id,
            { name: "Staging", type: "STAGING", computeId: source.compute.id },
        );

        expect(copy).toMatchObject({
            name: "Staging",
            type: "STAGING",
            projectId: source.project.id,
            protected: false,
        });
        expect(copy.deployedAt).toBeNull();
        const apps = await client.app.findMany({
            where: { environmentId: copy.id },
            include: {
                appPorts: true,
                appVolumes: true,
                plannedExtensions: true,
                appFileMounts: true,
                cronJobs: true,
                appBasicAuths: true,
                domains: true,
                deployments: true,
                stackMemberships: true,
            },
            orderBy: { name: "asc" },
        });
        expect(apps.map(({ name }) => name)).toEqual(["db", "web"]);
        const [db, web] = apps;
        if (!db || !web) throw new Error("Both Apps are copied.");
        expect(EnvVarUtils.decrypt(db.encryptedVariables)).toEqual({ POSTGRES_PASSWORD: "private" });
        expect(db).toMatchObject({
            appType: "POSTGRES",
            publicDomain: null,
            deployHookIdHash: null,
            liveReplicas: null,
        });
        expect(db.appPorts.map(({ port }) => port)).toEqual([5432]);
        // The copy starts with the same extensions, none of them tried yet.
        expect(db.postgresExtensions).toEqual(["vector"]);
        expect(db.plannedExtensions).toEqual([
            expect.objectContaining({ name: "vector", problem: null, triedAt: null }),
        ]);
        expect(db.appVolumes).toEqual([
            expect.objectContaining({
                containerMountPath: "/var/lib/postgresql",
                size: 2048,
                state: "PENDING",
                serverId: null,
            }),
        ]);
        expect(db.appVolumes[0]?.handle).not.toBe(source.db.appVolumes[0]?.handle);

        expect(EnvVarUtils.decrypt(web.encryptedVariables)).toEqual({
            DATABASE_URL: `postgres://shop:private@svc-${db.id}:5432/shop`,
            POOL_HOST: `svc-pgb-${db.id}`,
            OTHER: `svc-${source.db.id}-replica`,
        });
        expect(web).toMatchObject({
            // A push to main deploys the source only.
            autoDeploy: false,
            gitBranch: "main",
            replicas: 3,
            protection: "PASSWORD",
            networkPolicyPeerAppIds: JSON.stringify([db.id]),
        });
        expect(web.appVolumes).toEqual([
            expect.objectContaining({ containerMountPath: "/data", sharedVolumeId: db.appVolumes[0]?.id }),
        ]);
        expect(web.appFileMounts).toEqual([expect.objectContaining({ content: "encrypted-file" })]);
        expect(web.cronJobs).toEqual([expect.objectContaining({ name: "cleanup", command: "yarn cleanup" })]);
        expect(web.appBasicAuths).toEqual([
            expect.objectContaining({ username: "team", password: "encrypted-password" }),
        ]);
        expect(web.domains).toEqual([]);
        expect(web.deployments).toEqual([]);

        const stack = await client.stack.findFirstOrThrow({
            where: { environmentId: copy.id },
            include: { members: true },
        });
        expect(stack).toMatchObject({ name: "shop", configurationMode: "IMPORTED", autoDeploy: false });
        expect(stack.members).toEqual([
            expect.objectContaining({ appId: web.id, serviceName: "web", managedFields: '["replicas"]' }),
        ]);
        const shared = await client.environmentVariables.findUniqueOrThrow({ where: { environmentId: copy.id } });
        expect(EnvVarUtils.decrypt(shared.encryptedVariables)).toEqual({ WEB_URL: `http://svc-${web.id}:3000` });

        // The source is untouched.
        await expect(client.app.count({ where: { environmentId: source.environment.id } })).resolves.toBe(2);
        await expect(client.appDomain.count({ where: { appId: source.web.id } })).resolves.toBe(1);
    });

    it("copies an imported Stack with its Compose file, so the copy reads its dependencies and deploys", async () => {
        const client = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("environment-copy-stack");
        const { project, environment } = await createTestProjectAndEnvironment("stack", organization.id, compute.id);
        const imported = await stackService.importCompose(
            organization.id,
            {
                projectId: project.id,
                environmentId: environment.id,
                name: "Storefront",
                source: { sourceType: "INLINE", sourceYaml: compose },
                envFile: "",
            },
            randomUUID(),
        );

        const copy = await environmentCopyService.duplicate(organization.id, project.id, environment.id, {
            name: "Staging",
            type: "STAGING",
            computeId: compute.id,
        });

        const stack = await client.stack.findFirstOrThrow({
            where: { environmentId: copy.id },
            include: { drafts: true, members: true },
        });
        const [sourceDraft] = await client.stackDraft.findMany({ where: { stackId: imported.stackId } });
        expect(stack.drafts).toEqual([
            expect.objectContaining({
                status: sourceDraft?.status,
                encryptedSourceYaml: sourceDraft?.encryptedSourceYaml,
                encryptedSpec: sourceDraft?.encryptedSpec,
            }),
        ]);
        const web = await client.app.findFirstOrThrow({ where: { environmentId: copy.id, name: "web" } });
        const db = await client.app.findFirstOrThrow({ where: { environmentId: copy.id, name: "db" } });
        // The dependency comes from the copied draft's depends_on.
        expect((await projectConnectionsService.forEnvironments(organization.id, [copy.id])).get(copy.id)).toEqual([
            { source: web.id, target: db.id, variables: [] },
        ]);

        const deployment = await stackService.createReleaseAndDeploy(organization.id, stack.id);
        const child = await client.stackDeploymentApp.findFirstOrThrow({
            where: { stackDeploymentId: deployment.id, appId: web.id },
        });
        await appDeploymentService.run(web.id, child.deploymentId, async (snapshot) => {
            expect(snapshot.containerImageSource).toBe("acme/whoami:v1.11.0");
            return "DEPLOYING";
        });
        // The source Stack's Apps were not deployed.
        await expect(client.appDeployment.count({ where: { app: { environmentId: environment.id } } })).resolves.toBe(
            0,
        );
    });

    it("refuses an Environment of another Project or Organization, and a name the Project already has", async () => {
        const source = await sourceEnvironment();
        const other = await createTestOrganizationAndCompute("environment-copy-other");
        const input = { name: "Copy", type: "STAGING", computeId: source.compute.id } as const;

        await expect(
            environmentCopyService.duplicate(other.organization.id, source.project.id, source.environment.id, input),
        ).rejects.toThrow("Environment not found.");
        await expect(
            environmentCopyService.duplicate(source.organization.id, "another-project", source.environment.id, input),
        ).rejects.toThrow("Environment not found.");
        await expect(
            environmentCopyService.duplicate(source.organization.id, source.project.id, source.environment.id, {
                ...input,
                name: "Production",
            }),
        ).rejects.toThrow("An Environment with this name already exists in the Project.");
        // Nothing of a refused copy is left.
        await expect(
            ctx.getDataAccess().client.app.count({ where: { project: { id: source.project.id } } }),
        ).resolves.toBe(2);
    });
});
