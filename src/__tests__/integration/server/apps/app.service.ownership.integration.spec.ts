import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import appDomainService from "@/server/domains/app-domain.service";

describe("app service ownership boundaries", () => {
    const ctx = createPrismaTestContext("app-service-ownership");

    async function createCrossOrganizationApps() {
        const first = await createTestOrganizationAndCompute("resource-owner");
        const second = await createTestOrganizationAndCompute("resource-attacker");
        const { project: ownerProject, environment: ownerEnvironment } = await createTestProjectAndEnvironment(
            "Owner",
            first.organization.id,
            first.compute.id,
        );
        const { project: attackerProject, environment: attackerEnvironment } = await createTestProjectAndEnvironment(
            "Attacker",
            second.organization.id,
            second.compute.id,
        );
        const ownerApp = await ctx.getDataAccess().client.app.create({
            data: { name: "Owner App", projectId: ownerProject.id, environmentId: ownerEnvironment.id },
        });
        const attackerApp = await ctx.getDataAccess().client.app.create({
            data: { name: "Attacker App", projectId: attackerProject.id, environmentId: attackerEnvironment.id },
        });
        return {
            first,
            second,
            ownerProject,
            ownerEnvironment,
            attackerProject,
            attackerEnvironment,
            ownerApp,
            attackerApp,
        };
    }

    it("does not move an App into another Organization", async () => {
        const { ownerApp, attackerProject } = await createCrossOrganizationApps();

        await expect(
            appService.save({ id: ownerApp.id, name: "Stolen App", projectId: attackerProject.id }),
        ).rejects.toThrow("App not found.");
    });

    it("does not move an App into another Organization's Environment", async () => {
        const { ownerApp, ownerProject, attackerEnvironment } = await createCrossOrganizationApps();

        await expect(
            appService.save({
                id: ownerApp.id,
                name: ownerApp.name,
                projectId: ownerProject.id,
                environmentId: attackerEnvironment.id,
            }),
        ).rejects.toThrow("Environment not found.");
    });

    it("does not reassign an App domain to another Organization's App", async () => {
        const { first, second, ownerApp, attackerApp } = await createCrossOrganizationApps();
        const client = ctx.getDataAccess().client;
        const domain = await client.domain.create({
            data: { organizationId: first.organization.id, name: "example.com", status: "VERIFIED" },
        });
        const route = await client.appDomain.create({
            data: { appId: ownerApp.id, domainId: domain.id, hostname: "owner.example.com", port: 80 },
        });
        await client.appPort.create({ data: { appId: attackerApp.id, port: 80 } });

        await expect(
            appDomainService.save(second.organization.id, {
                id: route.id,
                appId: attackerApp.id,
                hostname: "owner.example.com",
                pathPrefix: "/",
                port: 80,
            }),
        ).rejects.toThrow("Domain not found.");
        await expect(
            appDomainService.save(second.organization.id, {
                appId: ownerApp.id,
                hostname: "stolen.example.com",
                pathPrefix: "/",
                port: 80,
            }),
        ).rejects.toThrow("App not found.");
    });

    it("does not reassign a Volume to another Organization's App", async () => {
        const { ownerApp, attackerApp } = await createCrossOrganizationApps();
        const volume = await ctx.getDataAccess().client.appVolume.create({
            data: { appId: ownerApp.id, containerMountPath: "/data", size: 100 },
        });

        await expect(
            appService.saveVolume({
                id: volume.id,
                appId: attackerApp.id,
                containerMountPath: "/stolen",
                size: 100,
            }),
        ).rejects.toThrow("Volume not found.");
    });

    it("does not reassign a File Mount to another Organization's App", async () => {
        const { ownerApp, attackerApp } = await createCrossOrganizationApps();
        const mount = await ctx.getDataAccess().client.appFileMount.create({
            data: { appId: ownerApp.id, containerMountPath: "/config", content: "owner" },
        });

        await expect(
            appService.saveFileMount({
                id: mount.id,
                appId: attackerApp.id,
                containerMountPath: "/config",
                content: "stolen",
            }),
        ).rejects.toThrow("File mount not found.");
    });

    it("does not reassign a Port to another Organization's App", async () => {
        const { ownerApp, attackerApp } = await createCrossOrganizationApps();
        const port = await ctx.getDataAccess().client.appPort.create({ data: { appId: ownerApp.id, port: 80 } });

        await expect(appService.savePort({ id: port.id, appId: attackerApp.id, port: 8080 })).rejects.toThrow(
            "Port not found.",
        );
    });

    it("moves a port's Routes and Health Check along when its number changes", async () => {
        const { ownerApp } = await createCrossOrganizationApps();
        const client = ctx.getDataAccess().client;
        const port = await client.appPort.create({ data: { appId: ownerApp.id, port: 80 } });
        const route = await client.appDomain.create({
            data: { appId: ownerApp.id, hostname: "web.example.com", port: 80 },
        });
        await client.app.update({
            where: { id: ownerApp.id },
            data: { healthChechHttpGetPath: "/", healthCheckHttpPort: 80, healthCheckTcpPort: 9090 },
        });

        await appService.savePort({ id: port.id, appId: ownerApp.id, port: 8080 });
        expect(await client.appDomain.findUniqueOrThrow({ where: { id: route.id } })).toMatchObject({ port: 8080 });
        // A Health Check on another port stays where it is.
        expect(await client.app.findUniqueOrThrow({ where: { id: ownerApp.id } })).toMatchObject({
            healthCheckHttpPort: 8080,
            healthCheckTcpPort: 9090,
        });
    });

    it("does not reassign Basic Auth to another Organization's App", async () => {
        const { ownerApp, attackerApp } = await createCrossOrganizationApps();
        const basicAuth = await appService.saveBasicAuth({ appId: ownerApp.id, username: "owner", password: "secret" });

        await expect(
            appService.saveBasicAuth({
                id: basicAuth.id,
                appId: attackerApp.id,
                username: "attacker",
                password: "changed",
            }),
        ).rejects.toThrow("Login not found.");
    });

    it("does not reassign a public port to another Organization's App", async () => {
        const { first, ownerApp, attackerApp } = await createCrossOrganizationApps();
        const appPublicPort = await ctx.getDataAccess().client.appPublicPort.create({
            data: { appId: ownerApp.id, computeId: first.compute.id, port: 80, publicPort: 30080 },
        });

        await expect(
            appService.savePublicPort({
                id: appPublicPort.id,
                appId: attackerApp.id,
                computeId: first.compute.id,
                port: 80,
                publicPort: 30081,
            }),
        ).rejects.toThrow("TCP/UDP port not found.");
    });

    it("lets one App publish a number over TCP and UDP, and refuses it to another App over either", async () => {
        const { first, ownerProject, ownerEnvironment, ownerApp } = await createCrossOrganizationApps();
        const otherApp = await ctx.getDataAccess().client.app.create({
            data: { name: "Other Owner App", projectId: ownerProject.id, environmentId: ownerEnvironment.id },
        });
        const exposure = { port: 30892, publicPort: 30892, computeId: first.compute.id };

        await appService.savePublicPort({ ...exposure, appId: ownerApp.id, protocol: "TCP" });
        // Each protocol of the number keeps the client's address or not on its own.
        await appService.savePublicPort({
            ...exposure,
            appId: ownerApp.id,
            protocol: "UDP",
            keepClientAddress: true,
        });
        await expect(appService.savePublicPort({ ...exposure, appId: otherApp.id, protocol: "UDP" })).rejects.toThrow(
            "Public port 30892/UDP is already in use by another App. Choose another, or leave it empty for a free one.",
        );
        await expect(
            appService.savePublicPort({ ...exposure, appId: otherApp.id, protocol: "TCP", publicPort: 30892 }),
        ).rejects.toThrow(
            "Public port 30892/TCP is already in use by another App. Choose another, or leave it empty for a free one.",
        );

        // An update keeps what it does not name, and is checked with it.
        const udp = await ctx.getDataAccess().client.appPublicPort.findFirstOrThrow({
            where: { appId: ownerApp.id, protocol: "UDP" },
        });
        await appService.savePublicPort({ id: udp.id, appId: ownerApp.id, port: 7882 });
        expect(
            await ctx.getDataAccess().client.appPublicPort.findMany({
                where: { computeId: first.compute.id, publicPort: 30892 },
                select: { appId: true, port: true, protocol: true, keepClientAddress: true },
                orderBy: { protocol: "asc" },
            }),
        ).toEqual([
            { appId: ownerApp.id, port: 30892, protocol: "TCP", keepClientAddress: false },
            { appId: ownerApp.id, port: 7882, protocol: "UDP", keepClientAddress: true },
        ]);

        // Without a number, the other App gets a free one of the Compute, at random from 10000.
        const assigned = await appService.savePublicPort({ port: 7883, appId: otherApp.id, protocol: "UDP" });
        expect(assigned.publicPort).toBeGreaterThanOrEqual(10_000);
        expect(assigned.publicPort).not.toBe(30892);
    });

    it("does not reassign a backup schedule to a different App Volume", async () => {
        const { first, ownerProject, ownerEnvironment, ownerApp } = await createCrossOrganizationApps();
        const secondApp = await ctx.getDataAccess().client.app.create({
            data: { name: "Second Owner App", projectId: ownerProject.id, environmentId: ownerEnvironment.id },
        });
        const ownerVolume = await ctx.getDataAccess().client.appVolume.create({
            data: { appId: ownerApp.id, containerMountPath: "/owner", size: 100 },
        });
        const secondVolume = await ctx.getDataAccess().client.appVolume.create({
            data: { appId: secondApp.id, containerMountPath: "/second", size: 100 },
        });
        const target = await ctx.getDataAccess().client.objectStorageConnection.create({
            data: {
                organizationId: first.organization.id,
                name: "Backups",
                bucketName: "backups",
                endpoint: "https://s3.example.com",
                region: "us-east-1",
                encryptedAccessKeyId: "encrypted",
                encryptedSecretKey: "encrypted",
            },
        });
        const schedule = await ctx.getDataAccess().client.backupPolicy.create({
            data: {
                organizationId: first.organization.id,
                computeId: first.compute.id,
                environmentId: ownerEnvironment.id,
                appId: ownerApp.id,
                volumeId: ownerVolume.id,
                storageConnectionId: target.id,
                name: "Nightly volume",
                kind: "VOLUME",
                schedule: "0 0 * * *",
                retentionMode: "COUNT",
                retentionCount: 7,
                encryptedRecoveryKey: "encrypted",
            },
        });

        await expect(
            backupPolicyService.save(first.organization.id, {
                id: schedule.id,
                appId: secondApp.id,
                volumeId: secondVolume.id,
                storageConnectionId: target.id,
                name: schedule.name,
                kind: "VOLUME",
                schedule: "0 1 * * *",
                enabled: true,
                retentionMode: "COUNT",
                retentionCount: 7,
            }),
        ).rejects.toThrow("Backup schedule not found.");
    });
    it("enforces sharing consent and Environment boundaries for new and saved references", async () => {
        const { ownerApp, ownerProject, ownerEnvironment, attackerApp } = await createCrossOrganizationApps();
        const db = ctx.getDataAccess().client;
        const consumer = await db.app.create({
            data: { name: "Consumer", projectId: ownerProject.id, environmentId: ownerEnvironment.id },
        });
        const source = await db.appVolume.create({
            data: {
                appId: ownerApp.id,
                containerMountPath: "/data",
                size: 100,
                sharedAccess: true,
                shareWithOtherApps: false,
            },
        });
        const reference = { appId: consumer.id, containerMountPath: "/shared", size: 100, sharedVolumeId: source.id };
        await expect(appService.saveVolume(reference)).rejects.toThrow("not available for sharing");
        await db.appVolume.update({ where: { id: source.id }, data: { shareWithOtherApps: true } });
        await expect(appService.saveVolume({ ...reference, appId: attackerApp.id })).rejects.toThrow(
            "not available for sharing",
        );
        const saved = await appService.saveVolume(reference);
        expect(saved.sharedVolumeId).toBe(source.id);
        await db.appVolume.update({ where: { id: source.id }, data: { shareWithOtherApps: false } });
        await expect(appService.saveVolume({ appId: consumer.id, id: saved.id, readOnly: true })).rejects.toThrow(
            "not available for sharing",
        );
    });
});
