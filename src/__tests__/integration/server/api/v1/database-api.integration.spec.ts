import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { handleApiV1Request } from "@/api/v1/api-index";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";

describe("REST API v1 databases", () => {
    const dbCtx = createPrismaTestContext("database-api");
    beforeEach(() => vi.stubEnv("BETTER_AUTH_SECRET", "test-better-auth-secret"));

    async function setup() {
        const { user, organization } = await userService.registerUser(
            `databases-${crypto.randomUUID()}@example.com`,
            "test-password",
        );
        const compute = await dbCtx.getDataAccess().client.compute.create({
            data: { organizationId: organization.id, name: "Compute", status: "READY" },
        });
        const { environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const key = await restApiKeyService.create(user.id, organization.id, { name: crypto.randomUUID() });
        const create = (body: unknown) =>
            handleApiV1Request(
                new Request(`http://fastploy.test/api/v1/environments/${environment.id}/databases`, {
                    method: "POST",
                    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                    body: JSON.stringify(body),
                }),
            );
        return { create };
    }

    it("adds a database on the version and size asked for, and the template's for the rest", async () => {
        const { create } = await setup();
        const response = await create({
            engine: "mysql",
            name: "shop",
            version: "8.4",
            size: { cpuReservation: null, memoryReservation: 1_024, volumeSize: 20_480 },
        });
        expect(response.status).toBe(200);
        const created = await response.json();
        expect(created).toMatchObject({ name: "shop", version: { value: "8.4", label: "MySQL 8.4" } });
        const app = await dbCtx.getDataAccess().client.app.findUniqueOrThrow({
            where: { id: created.appId },
            include: { appVolumes: true },
        });
        expect(app.containerImageSource).toMatch(/^mysql:8\.4\./);
        expect(app).toMatchObject({ cpuReservation: null, memoryReservation: 1_024 });
        expect(app.appVolumes[0]?.size).toBe(20_480);

        const redis = await (await create({ engine: "redis", size: { memoryReservation: null } })).json();
        expect(redis.version).toEqual({ value: "8.10", label: "Redis 8.10" });
        const stored = await dbCtx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: redis.appId } });
        expect(stored).toMatchObject({ cpuReservation: 250, memoryReservation: null });
    });

    it("refuses a version or size in the dashboard's words", async () => {
        const { create } = await setup();
        const refused = async (body: unknown) => {
            const response = await create(body);
            return { status: response.status, problem: await response.json() };
        };
        const version = await refused({ engine: "mysql", version: "5.7" });
        expect(version.status).toBe(400);
        expect(version.problem.detail).toBe("Fastploy runs MySQL 9.7 or MySQL 8.4.");
        const cpu = await refused({ engine: "redis", size: { cpuReservation: 10 } });
        expect(cpu.status).toBe(422);
        expect(JSON.stringify(cpu.problem)).toContain("Reserve at least 0.1 CPU, or none.");
        const volume = await refused({ engine: "postgres", size: { volumeSize: 2_048 } });
        expect(volume.status).toBe(400);
        expect(volume.problem.detail).toBe("A PostgreSQL Volume needs at least 4 GB.");
    });
});
