import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import appVariablesService from "@/server/apps/app-variables.service";
import postgresExtensionService from "@/server/apps/postgres-extension.service";
import variableRequestService from "@/server/apps/variable-request.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import appDomainService from "@/server/domains/app-domain.service";
import appJobService from "@/server/jobs/app-job.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

const MANAGED = [
    "containerImageSource",
    "appPorts",
    "domains",
    "appVolumes",
    "cronJobs",
    "env.API_URL",
    "extensions.vector",
];
const FILE_APPLY = { source: "stack" } as const;
const job = { name: "nightly", schedule: "0 3 * * *", command: "yarn report", enabled: true, timeoutMinutes: 60 };

describe("what an App's fastploy.yaml sets, written from anywhere but the file", () => {
    const ctx = createPrismaTestContext("file-managed-writes");

    async function managedApp() {
        const client = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("managed-writes");
        const { project, environment } = await createTestProjectAndEnvironment(
            "managed-writes",
            organization.id,
            compute.id,
        );
        const app = await client.app.create({
            data: {
                name: "web",
                projectId: project.id,
                environmentId: environment.id,
                sourceType: "CONTAINER",
                containerImageSource: "ghcr.io/acme/web:1",
                encryptedVariables: EnvVarUtils.encrypt({ API_URL: "https://api.acme.dev" }),
                appPorts: { create: { port: 3000 } },
                appVolumes: { create: { containerMountPath: "/data", size: 1024 } },
                domains: { create: { hostname: "web.acme.dev", port: 3000 } },
                cronJobs: { create: job },
            },
            include: { appPorts: true, appVolumes: true, domains: true, cronJobs: true },
        });
        const stack = await client.stack.create({
            data: {
                name: "shop",
                organizationId: organization.id,
                projectId: project.id,
                environmentId: environment.id,
                configurationMode: "FILE",
            },
        });
        await client.stackMember.create({
            data: {
                stackId: stack.id,
                serviceName: "web",
                appId: app.id,
                managedFields: JSON.stringify(MANAGED),
                fileImage: "ghcr.io/acme/web",
            },
        });
        return { organizationId: organization.id, app };
    }

    afterEach(() => vi.restoreAllMocks());

    it("refuses ports, domains, Volumes, cron jobs and extensions, naming the file's key", async () => {
        const { organizationId, app } = await managedApp();
        const [port] = app.appPorts;
        const [volume] = app.appVolumes;
        const [appDomain] = app.domains;
        const [scheduled] = app.cronJobs;
        const file = "managed by fastploy.yaml in Stack shop.";

        await expect(appService.savePort({ appId: app.id, port: 8080 })).rejects.toThrow(
            `Ports are ${file} Change ports in the file instead.`,
        );
        await expect(appService.deletePortById(port.id)).rejects.toThrow(`Ports are ${file}`);
        await expect(
            appService.saveVolume({ appId: app.id, containerMountPath: "/cache", size: 512, readOnly: false }),
        ).rejects.toThrow(`Volumes are ${file} Change volumes in the file instead.`);
        await expect(appService.deleteVolumeById(volume.id)).rejects.toThrow(`Volumes are ${file}`);
        await expect(
            appDomainService.save(organizationId, {
                appId: app.id,
                hostname: "shop.acme.dev",
                pathPrefix: "/",
                port: 3000,
            }),
        ).rejects.toThrow(`Domains are ${file} Change domains in the file instead.`);
        await expect(appDomainService.remove(appDomain.id)).rejects.toThrow(`Domains are ${file}`);
        await expect(appJobService.save(app.id, { ...job, command: "yarn other" })).rejects.toThrow(
            `Cron jobs are ${file} Change cronJobs in the file instead.`,
        );
        await expect(appJobService.setEnabled(app.id, scheduled.id, false)).rejects.toThrow(`Cron jobs are ${file}`);
        await expect(appJobService.delete(app.id, scheduled.id)).rejects.toThrow(`Cron jobs are ${file}`);
        await expect(postgresExtensionService.remove(app.id, "vector")).rejects.toThrow(
            `The vector extension is ${file} Change extensions in the file instead.`,
        );

        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({
            where: { id: app.id },
            include: { appPorts: true, appVolumes: true, domains: true, cronJobs: true },
        });
        expect(stored.appPorts.map(({ port }) => port)).toEqual([3000]);
        expect(stored.appVolumes.map(({ containerMountPath }) => containerMountPath)).toEqual(["/data"]);
        expect(stored.domains.map(({ hostname }) => hostname)).toEqual(["web.acme.dev"]);
        expect(stored.cronJobs).toEqual([expect.objectContaining({ command: "yarn report", enabled: true })]);
    });

    it("refuses the file's variables in both sets and through a variable request, and keeps the others open", async () => {
        const { organizationId, app } = await managedApp();
        const client = ctx.getDataAccess().client;
        const refusal = "API_URL is managed by fastploy.yaml in Stack shop. Change env in the file instead.";

        await expect(appVariablesService.setValues(app.id, { API_URL: "https://evil.dev" })).rejects.toThrow(refusal);
        await expect(appVariablesService.setValues(app.id, { API_URL: null })).rejects.toThrow(refusal);
        await expect(appVariablesService.setValues(app.id, { API_URL: "https://pr.dev" }, "preview")).rejects.toThrow(
            refusal,
        );
        const user = await client.user.create({
            data: { id: crypto.randomUUID(), email: "ada@example.com", name: "Ada Lovelace" },
        });
        const request = await variableRequestService.create(organizationId, user.id, {
            appId: app.id,
            names: ["API_URL"],
            preview: false,
        });
        await expect(
            variableRequestService.fulfill(organizationId, request.id, { API_URL: "https://evil.dev" }),
        ).rejects.toThrow(refusal);

        await expect(appVariablesService.setValues(app.id, { LOG_LEVEL: "debug" })).resolves.toEqual([
            "API_URL",
            "LOG_LEVEL",
        ]);
        const stored = await client.app.findUniqueOrThrow({ where: { id: app.id } });
        expect(EnvVarUtils.decrypt(stored.encryptedVariables)).toEqual({
            API_URL: "https://api.acme.dev",
            LOG_LEVEL: "debug",
        });
        expect(EnvVarUtils.decrypt(stored.encryptedPreviewVariables)).toEqual({});
    });

    it("rolls back to another tag of the file's image, never to another repository", async () => {
        const { app } = await managedApp();
        const deploy = vi.spyOn(appService, "buildAndDeploy").mockResolvedValue("deployment");
        const reserve = vi.spyOn(appDeploymentService, "reserveRetryInTransaction");

        reserve.mockResolvedValueOnce({ image: "ghcr.io/evil/web:1" } as never);
        await expect(
            appService.redeployPrevious(app.id, "earlier", { trigger: "rollback", triggeredBy: "Alex" }),
        ).rejects.toThrow("The image is managed by fastploy.yaml in Stack shop. Change image in the file instead.");
        expect(deploy).not.toHaveBeenCalled();

        reserve.mockResolvedValueOnce({ image: "ghcr.io/acme/web:0" } as never);
        await appService.redeployPrevious(app.id, "earlier", { trigger: "rollback", triggeredBy: "Alex" });
        expect(deploy).toHaveBeenCalledTimes(1);
        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: app.id } });
        expect(stored.containerImageSource).toBe("ghcr.io/acme/web:0");
    });

    it("lets the file's own apply write what it manages", async () => {
        const { app } = await managedApp();

        await appService.savePort({ appId: app.id, port: 8080 }, undefined, FILE_APPLY);
        await appVariablesService.setValues(app.id, { API_URL: "https://api2.acme.dev" }, "app", FILE_APPLY);

        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({
            where: { id: app.id },
            include: { appPorts: true },
        });
        expect(stored.appPorts.map(({ port }) => port).sort()).toEqual([3000, 8080]);
        expect(EnvVarUtils.decrypt(stored.encryptedVariables)).toEqual({ API_URL: "https://api2.acme.dev" });
    });
});
