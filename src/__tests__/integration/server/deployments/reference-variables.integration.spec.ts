import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import { deliveredVariables } from "@/server/deployments/deployment-variables.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

const ref = (inner: string) => ["$", "{{", inner, "}}"].join("");

describe("reference variables in Deployment snapshots", () => {
    const dbCtx = createPrismaTestContext("reference-variables");

    it("freezes what referenced services offer into the snapshot, from the App's own Environment", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("references");
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const other = await createTestProjectAndEnvironment("Other", organization.id, compute.id);
        const client = dbCtx.getDataAccess().client;
        const app = (id: string, name: string, data: Record<string, unknown>, environmentId = environment.id) =>
            client.app.create({
                data: {
                    id,
                    name,
                    projectId: environmentId === environment.id ? project.id : other.project.id,
                    environmentId,
                    ...data,
                },
            });
        await app("app-db", "db", {
            appType: "POSTGRES",
            sourceType: "CONTAINER",
            containerImageSource: "postgres:17",
            encryptedVariables: EnvVarUtils.encrypt({
                POSTGRES_DB: "shop",
                POSTGRES_USER: "shop",
                POSTGRES_PASSWORD: "s3cret",
            }),
            appPorts: { create: { port: 5432 } },
        });
        await app("app-api", "api", {
            appPorts: { create: { port: 8080 } },
            domains: { create: { hostname: "api.shop.test", pathPrefix: "/", port: 8080 } },
        });
        await app("app-db-other", "db", { appType: "APP" }, other.environment.id);
        await app("app-web", "web", {
            encryptedVariables: EnvVarUtils.encrypt({
                DATABASE_URL: ref("db.DATABASE_URL"),
                API_URL: `${ref("api.URL")}/v1`,
                REGION: ref("environment.REGION"),
            }),
        });
        await client.environmentVariables.create({
            data: { environmentId: environment.id, encryptedVariables: EnvVarUtils.encrypt({ REGION: "eu" }) },
        });

        const snapshot = await appService.getExtendedForSnapshot("app-web");

        expect(snapshot.environment.serviceVariables).toEqual({
            db: { DATABASE_URL: "postgresql://shop:s3cret@svc-app-db:5432/shop" },
            api: { URL: "https://api.shop.test" },
        });
        expect(deliveredVariables(snapshot).variables).toEqual({
            DATABASE_URL: "postgresql://shop:s3cret@svc-app-db:5432/shop",
            API_URL: "https://api.shop.test/v1",
            REGION: "eu",
        });
    });
});
