import { randomUUID } from "node:crypto";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { handleApiV1Request } from "@/api/v1/api-index";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import fastployBackupsService from "@/server/connections/fastploy-backups.service";
import stackService from "@/server/stacks/stack.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({
    default: { run: vi.fn(), reconcile: vi.fn() },
}));

const compose = `services:
  web:
    image: acme/whoami:v1.11.0
    expose: [80]
    volumes:
      - uploads:/uploads
volumes:
  uploads:
`;

/** Drill 12 step 1: a new Volume lists its daily Volume Backup as soon as it exists, however it was created. */
describe("Default Backups at creation", () => {
    const ctx = createPrismaTestContext("default-backups-at-creation");
    const db = () => ctx.getDataAccess().client;
    beforeEach(() => vi.stubEnv("BETTER_AUTH_SECRET", "test-better-auth-secret"));
    afterEach(() => vi.restoreAllMocks());

    async function setup() {
        const { user, organization } = await userService.registerUser(
            `default-backups-${randomUUID()}@example.com`,
            "test-password",
        );
        const compute = await db().compute.create({
            data: { organizationId: organization.id, name: "Compute", status: "READY" },
        });
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId: organization.id,
                name: "Fastploy Backups",
                bucketName: "fastploy-backups",
                endpoint: "https://r2.example.com",
                region: "auto",
                encryptedAccessKeyId: "encrypted",
                encryptedSecretKey: "encrypted",
                managed: true,
            },
        });
        vi.spyOn(fastployBackupsService, "ensure").mockResolvedValue(storage);
        vi.spyOn(fastployBackupsService, "available").mockReturnValue(true);
        return { user, organization, project, environment };
    }

    const volumeBackups = (appId: string) =>
        db().backupPolicy.findMany({
            where: { appId, kind: "VOLUME", deletedAt: null },
            select: { name: true, schedule: true, enabled: true, byDefault: true },
        });

    it("gives a Volume added through the API its Volume Backup at once", async () => {
        const { user, organization, project, environment } = await setup();
        const app = await db().app.create({
            data: { name: "notes", projectId: project.id, environmentId: environment.id },
        });
        const key = await restApiKeyService.create(user.id, organization.id, { name: "drill" });
        const call = (method: string, path: string, body?: unknown) =>
            handleApiV1Request(
                new Request(`http://fastploy.test/api/v1${path}`, {
                    method,
                    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                    body: body === undefined ? undefined : JSON.stringify(body),
                }),
            );
        const current = await (await call("GET", `/apps/${app.id}`)).json();

        const saved = await call("POST", "/apps", {
            ...current,
            appVolumes: [
                {
                    containerMountPath: "/data",
                    size: 1_024,
                    sharedAccess: false,
                    readOnly: false,
                    shareWithOtherApps: false,
                },
            ],
        });

        expect(saved.status).toBe(200);
        expect(await volumeBackups(app.id)).toEqual([
            { name: "notes /data backups", schedule: "30 3 * * *", enabled: true, byDefault: true },
        ]);
    });

    it("gives the Volumes of an imported Compose file their Volume Backups at once", async () => {
        const { organization, project, environment } = await setup();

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

        const [web] = imported.appIds;
        if (!web) throw new Error("the imported web App");
        expect(await volumeBackups(web)).toEqual([
            { name: "web /uploads backups", schedule: "30 3 * * *", enabled: true, byDefault: true },
        ]);
    });

    it("leaves a fastploy.yaml database's database Backups to the file", async () => {
        const { organization, project, environment } = await setup();
        const database = await db().app.create({
            data: {
                name: "db",
                projectId: project.id,
                environmentId: environment.id,
                appType: "POSTGRES",
                containerImageSource: "postgres:16-alpine",
                encryptedVariables: EnvVarUtils.encrypt(EnvVarUtils.parse("POSTGRES_PASSWORD=secret")),
                appPorts: { create: [{ port: 5432 }] },
                appVolumes: { create: [{ containerMountPath: "/var/lib/postgresql/data", size: 1_024 }] },
            },
        });
        const stack = await db().stack.create({
            data: {
                organizationId: organization.id,
                projectId: project.id,
                environmentId: environment.id,
                name: "shop",
                sourceType: "INLINE",
                configurationMode: "FILE",
            },
        });
        await db().stackMember.create({ data: { stackId: stack.id, appId: database.id, serviceName: "db" } });

        await backupPolicyService.backUpNewApps(organization.id, [database.id]);

        expect(await db().backupPolicy.count({ where: { appId: database.id, kind: { not: "VOLUME" } } })).toBe(0);
        expect(await volumeBackups(database.id)).toEqual([
            expect.objectContaining({ name: "db /var/lib/postgresql/data backups", byDefault: true }),
        ]);
    });

    it("keeps going when one App's default cannot be made, which the worker's check retries", async () => {
        const { organization, project, environment } = await setup();
        const [first, second] = await Promise.all(
            ["first", "second"].map((name) =>
                db().app.create({
                    data: {
                        name,
                        projectId: project.id,
                        environmentId: environment.id,
                        appVolumes: { create: [{ containerMountPath: "/data", size: 1_024 }] },
                    },
                }),
            ),
        );
        if (!first || !second) throw new Error("two Apps");
        vi.mocked(fastployBackupsService.ensure).mockRejectedValueOnce(new Error("storage down"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

        await backupPolicyService.backUpNewApps(organization.id, [first.id, second.id]);

        expect(warn).toHaveBeenCalledWith(expect.stringContaining(first.id), expect.any(Error));
        expect(await volumeBackups(first.id)).toEqual([]);
        expect(await volumeBackups(second.id)).toHaveLength(1);
    });
});
