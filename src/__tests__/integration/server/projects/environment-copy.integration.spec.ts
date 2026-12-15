import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import environmentCopyService from "@/server/projects/environment-copy.service";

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
                encryptedVariables: "encrypted-db-variables",
                publicDomain: "db-public.fastploy.test",
                deployHookIdHash: "hook-hash",
                liveReplicas: 1,
                appPorts: { create: [{ port: 5432 }] },
                appVolumes: { create: [{ containerMountPath: "/var/lib/postgresql", size: 2048, state: "READY" }] },
            },
            include: { appVolumes: true },
        });
        const web = await client.app.create({
            data: {
                name: "web",
                projectId: project.id,
                environmentId: environment.id,
                encryptedVariables: "encrypted-web-variables",
                gitBranch: "main",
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
            data: { environmentId: environment.id, encryptedVariables: "encrypted-shared" },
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
        expect(db).toMatchObject({
            appType: "POSTGRES",
            encryptedVariables: "encrypted-db-variables",
            publicDomain: null,
            deployHookIdHash: null,
            liveReplicas: null,
        });
        expect(db.appPorts.map(({ port }) => port)).toEqual([5432]);
        expect(db.appVolumes).toEqual([
            expect.objectContaining({
                containerMountPath: "/var/lib/postgresql",
                size: 2048,
                state: "PENDING",
                serverId: null,
            }),
        ]);
        expect(db.appVolumes[0]?.handle).not.toBe(source.db.appVolumes[0]?.handle);

        expect(web).toMatchObject({
            encryptedVariables: "encrypted-web-variables",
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
        expect(stack).toMatchObject({ name: "shop", configurationMode: "IMPORTED" });
        expect(stack.members).toEqual([
            expect.objectContaining({ appId: web.id, serviceName: "web", managedFields: '["replicas"]' }),
        ]);
        await expect(client.environmentVariables.findUnique({ where: { environmentId: copy.id } })).resolves.toEqual(
            expect.objectContaining({ encryptedVariables: "encrypted-shared" }),
        );

        // The source is untouched.
        await expect(client.app.count({ where: { environmentId: source.environment.id } })).resolves.toBe(2);
        await expect(client.appDomain.count({ where: { appId: source.web.id } })).resolves.toBe(1);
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
