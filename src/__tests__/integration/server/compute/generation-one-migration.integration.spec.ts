import { enrollTestServer } from "@/__tests__/agent-identity-test.utils";
import { migrationStatements } from "@/__tests__/migration-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";

/** A generation 1 Compute whose Servers were wiped joins the runtime and keeps what runs on it. */
describe("the migration of a generation 1 Compute", () => {
    const ctx = createPrismaTestContext("generation-one-migration");
    const db = () => ctx.getDataAccess().client;

    beforeEach(() => {
        process.env.BETTER_AUTH_SECRET = "generation-one-migration-secret";
        process.env.FP_PLATFORM_DOMAIN = "fastploy.test";
    });

    it("drops its old Servers, resolves their Alerts, keeps its Apps and takes new Servers", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("old");
        await db().compute.update({
            where: { id: compute.id },
            data: {
                status: "UNREACHABLE",
                agentCredentialHash: "old-compute-credential",
                agentVersion: "0.7.0",
                agentEnrolledAt: new Date("2026-09-25T08:03:58Z"),
                agentLastSeenAt: new Date("2026-11-25T06:19:28Z"),
                registryHost: "10.43.210.120:5000",
                addressLabel: "old-label",
            },
        });
        const oldServer = await db().computeNode.create({
            data: {
                computeId: compute.id,
                name: "server-1",
                privateIp: "10.206.140.1",
                networkInterface: "netmaker",
                agentCredentialHash: "old-server-credential",
            },
        });
        const { environment } = await createTestProjectAndEnvironment("old", organization.id, compute.id);
        const app = await db().app.create({
            data: { name: "web", projectId: environment.projectId, environmentId: environment.id },
        });
        const alert = (subjectId: string, kind: "SERVER_OFFLINE" | "BACKUP_FAILED") =>
            db().alert.create({
                data: {
                    organizationId: organization.id,
                    kind,
                    subjectId,
                    subjectName: subjectId,
                    path: "/compute",
                    detail: "",
                    computeId: compute.id,
                },
            });
        const offline = await alert(oldServer.id, "SERVER_OFFLINE");
        const backup = await alert(app.id, "BACKUP_FAILED");

        for (const statement of await migrationStatements("20270126090000_generation_one_compute_joins_runtime"))
            await db().$executeRawUnsafe(statement);

        expect(await db().compute.findUniqueOrThrow({ where: { id: compute.id } })).toMatchObject({
            generation: 2,
            status: "CONNECTING",
            agentCredentialHash: null,
            agentVersion: null,
            agentEnrolledAt: null,
            agentLastSeenAt: null,
            registryHost: null,
            addressLabel: "old-label",
        });
        expect(await db().computeNode.count({ where: { computeId: compute.id } })).toBe(0);
        expect(await db().alert.findUniqueOrThrow({ where: { id: offline.id } })).toMatchObject({
            resolvedAt: expect.any(Date),
        });
        expect(await db().alert.findUniqueOrThrow({ where: { id: backup.id } })).toMatchObject({ resolvedAt: null });
        expect(await db().app.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({
            environmentId: environment.id,
        });

        const { serverId } = await enrollTestServer(compute.id, "server-1");
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: serverId } })).toMatchObject({
            computeId: compute.id,
            generation: 2,
            name: "server-1",
        });
    });
});
