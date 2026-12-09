import { randomUUID } from "node:crypto";
import { startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import computeCredentialsService from "@/server/compute/compute-credentials.service";
import computeRegistryService, { REGISTRY_IMAGE } from "@/server/compute/compute-registry.service";
import fastployBackupsService from "@/server/connections/fastploy-backups.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { storageCredentialsZodModel, storageKeyZodModel } from "@/shared/agent-protocol/v1/storage";
import { required } from "@/shared/utils/required.utils";

const HOUR = 3_600_000;
const ACCOUNT = "a".repeat(32);

/** The claims of an R2 credential's JWT, which R2 enforces: its bucket, actions and prefixes. */
function r2Claims(sessionToken: string | null) {
    const jwt = Buffer.from(sessionToken ?? "", "base64")
        .toString()
        .replace(/^jwt\//, "");
    return JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as {
        bucket: string;
        actions: string[];
        paths: { prefixPaths: string[] };
    };
}

/**
 * Each consumer of a Compute's object storage gets a credential for its own prefix, sealed to the Server that uses it,
 * renewed before it expires, and an Alert opens while a Server cannot take its renewal.
 */
describe("storage credentials", () => {
    const ctx = createPrismaTestContext("compute-credentials");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "compute-credentials-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "compute-credentials-integration-gateway-key");
        vi.stubEnv("FP_BACKUPS_R2_ACCOUNT_ID", ACCOUNT);
        vi.stubEnv("FP_BACKUPS_R2_BUCKET", "fastploy-backups");
        vi.stubEnv("FP_BACKUPS_R2_ACCESS_KEY_ID", "platform-key");
        vi.stubEnv("FP_BACKUPS_R2_SECRET_ACCESS_KEY", "platform-secret");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /**
     * Two Servers with `wg0` addresses as enrollment keeps them (with the mesh's prefix), the second a Build Server; a
     * production PostgreSQL database with Continuous PostgreSQL on Fastploy Backups running on the first, and a preview
     * one whose policy names a bucket that can only hand out its own key.
     */
    async function seed() {
        fake = await startFakeAgent({ servers: 2, capabilities: ["storage.credentials", "registry"] });
        const [apps, builds] = fake.servers as [(typeof fake.servers)[number], (typeof fake.servers)[number]];
        await db().computeNode.update({
            where: { id: builds.id },
            data: { roles: ["build"], meshAddress: "10.192.7.2/24" },
        });
        await db().computeNode.update({ where: { id: apps.id }, data: { meshAddress: "10.192.7.1/24" } });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const organizationId = compute.organizationId;
        const project = await db().project.create({ data: { name: "Storage", organizationId } });
        const environment = (type: "PRODUCTION" | "PREVIEW") =>
            db().environment.create({
                data: {
                    id: randomUUID(),
                    organizationId,
                    projectId: project.id,
                    computeId: compute.id,
                    name: type,
                    slug: type.toLowerCase(),
                    type,
                },
            });
        const fastploy = await fastployBackupsService.ensure(organizationId);
        const ownKey = await db().objectStorageConnection.create({
            data: {
                organizationId,
                name: "Own",
                bucketName: "own",
                endpoint: "https://storage.example.com",
                region: "eu",
                encryptedAccessKeyId: CryptoUtils.encrypt("own-key"),
                encryptedSecretKey: CryptoUtils.encrypt("own-secret"),
            },
        });
        const database = async (environmentId: string, storageConnectionId: string, serverId: string) => {
            const app = await db().app.create({
                data: {
                    name: "db",
                    projectId: project.id,
                    environmentId,
                    appType: "POSTGRES",
                    sourceType: "CONTAINER",
                },
            });
            await db().replica.create({ data: { id: `r-${app.id}`, appId: app.id, environmentId, serverId } });
            const policy = await db().backupPolicy.create({
                data: {
                    organizationId,
                    computeId: compute.id,
                    environmentId,
                    appId: app.id,
                    storageConnectionId,
                    name: "Continuous",
                    kind: "POSTGRES_PHYSICAL",
                    schedule: "0 2 * * *",
                    encryptedRecoveryKey: CryptoUtils.encrypt("recovery"),
                },
            });
            return { app, policy };
        };
        const production = await database((await environment("PRODUCTION")).id, fastploy?.id ?? "", apps.id);
        await database((await environment("PREVIEW")).id, ownKey.id, apps.id);
        return { apps, builds, organizationId, compute, production };
    }

    type Server = NonNullable<typeof fake>["servers"][number];
    /** The credentials of the latest document a Server took. */
    const credentialsOf = (server: Server) =>
        storageCredentialsZodModel.parse(server.latest("storage.credentials")?.payload ?? { credentials: [] })
            .credentials;

    /** What a Server holds once it opened its latest document: each credential with its key. */
    function opened(server: Server) {
        return credentialsOf(server).map(({ sealedKey, ...credential }) => ({
            ...credential,
            key: storageKeyZodModel.parse(
                JSON.parse(server.identity.open(Buffer.from(sealedKey, "base64")).toString()),
            ),
        }));
    }

    it("seals each consumer's credential to the Server that uses it, reaching its own prefix only", async () => {
        const { apps, builds, organizationId, compute, production } = await seed();
        expect(await computeCredentialsService.deliver(compute.id)).toEqual([]);
        for (const server of [apps, builds]) await agentWorkService.deliver(server.id);

        // The registry runs on the Build Server, and only it holds the registry's credential.
        const [found, ...elsewhere] = opened(builds);
        expect(elsewhere).toEqual([]);
        const registry = required(found);
        expect(registry).toMatchObject({
            consumer: "REGISTRY",
            subject: "registry",
            bucket: "fastploy-backups",
            endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`,
            prefix: `organizations/${organizationId}/computes/${compute.id}/registry/`,
        });
        expect(r2Claims(registry.key.sessionToken ?? null).paths.prefixPaths).toEqual([registry.prefix]);

        // The production database's WAL stream, on its own Server; the preview's bucket could only give it its key.
        const [stream, ...more] = opened(apps);
        expect(more).toEqual([]);
        const wal = required(stream);
        const walPrefix = `organizations/${organizationId}/backup-policies/${production.policy.id}/runs/wal/`;
        expect(wal).toMatchObject({ consumer: "WAL", subject: production.policy.id, prefix: walPrefix });
        const claims = r2Claims(wal.key.sessionToken ?? null);
        expect(claims.paths.prefixPaths).toEqual([walPrefix]);
        expect(claims.actions).not.toContain("DeleteObject");
        expect(new Date(wal.expiresAt ?? 0).getTime()).toBeGreaterThan(Date.now() + 71 * HOUR);

        // Neither the work item kept by the control plane nor the row holds the key in plain text.
        const stored = JSON.stringify(await db().agentWork.findMany({ where: { kind: "storage.credentials" } }));
        expect(stored).not.toContain(wal.key.secretAccessKey);
        const rows = JSON.stringify(await db().computeCredential.findMany());
        expect(rows).not.toContain(wal.key.secretAccessKey);
        const applied = await db().computeNode.findUniqueOrThrow({ where: { id: apps.id } });
        expect(applied.storageAppliedRevision).toBe(apps.latest("storage.credentials")?.revision);
        expect(await db().computeCredential.findFirst({ where: { consumer: "WAL" } })).toMatchObject({
            heldExpiresAt: new Date(wal.expiresAt ?? 0),
        });
    });

    it("runs the registry on the Build Server: its document names the image and its key, sealed to it alone", async () => {
        const { apps, builds, compute } = await seed();
        await computeCredentialsService.deliver(compute.id);
        for (const server of [apps, builds]) await agentWorkService.deliver(server.id);

        const document = (server: Server) =>
            storageCredentialsZodModel.parse(server.latest("storage.credentials")?.payload ?? { credentials: [] });
        const registry = document(builds).registry;
        expect(registry).toMatchObject({ image: REGISTRY_IMAGE, redeployedAt: null });
        const key = builds.identity.open(Buffer.from(registry?.sealedKey ?? "", "base64")).toString();
        expect(key).toBe(await computeRegistryService.key(compute.id));
        expect(document(apps).registry).toBeNull();
        // Every Server pulls from it at its wg0 address.
        const row = await db().compute.findUniqueOrThrow({ where: { id: compute.id } });
        expect(row.registryHost).toBe("10.192.7.2:5000");
        expect(CryptoUtils.decrypt(row.registryKey ?? "")).toBe(key);
        expect(JSON.stringify(await db().agentWork.findMany())).not.toContain(key);

        // The operator's "update registry" makes its container anew: a new revision with the redeploy's time.
        const first = builds.latest("storage.credentials")?.revision;
        await computeRegistryService.redeploy(compute.id, new Date("2026-12-08T09:30:00.000Z"));
        await agentWorkService.deliver(builds.id);
        expect(builds.latest("storage.credentials")?.revision).not.toBe(first);
        expect(document(builds).registry?.redeployedAt).toBe("2026-12-08T09:30:00.000Z");
    });

    it("starts the registry on another Server once its Server is lost, never on one whose Agent cannot run it", async () => {
        const { apps, builds, compute } = await seed();
        await computeCredentialsService.deliver(compute.id);
        const registryRow = () => db().computeCredential.findFirstOrThrow({ where: { consumer: "REGISTRY" } });
        expect((await registryRow()).serverId).toBe(builds.id);

        // A Server that is merely between sessions, its lease renewed, keeps it.
        await db().agentSession.updateMany({ where: { serverId: builds.id }, data: { closedAt: new Date() } });
        await db().serverLease.create({
            data: { serverId: builds.id, renewedAt: new Date(), watchingSince: new Date(), contacts: [], epochs: [] },
        });
        await computeCredentialsService.followRegistries();
        expect((await registryRow()).serverId).toBe(builds.id);

        // Lost: no session and no renewal for longer than the lease.
        await computeCredentialsService.followRegistries(new Date(Date.now() + 91_000));
        expect((await registryRow()).serverId).toBe(apps.id);
        const moved = await db().compute.findUniqueOrThrow({ where: { id: compute.id } });
        expect(moved.registryHost).toBe("10.192.7.1:5000");
        await agentWorkService.deliver(apps.id);
        expect(apps.latest("storage.credentials")?.payload).toMatchObject({ registry: { image: REGISTRY_IMAGE } });

        // An Agent that does not run the registry is no place for it.
        await db().agentSession.updateMany({
            where: { serverId: apps.id },
            data: { capabilities: ["storage.credentials"] },
        });
        await db().computeCredential.deleteMany({ where: { consumer: "REGISTRY" } });
        await computeCredentialsService.followRegistries(new Date(Date.now() + 91_000));
        expect(await db().computeCredential.count({ where: { consumer: "REGISTRY" } })).toBe(0);
    });

    it("gives a moved database's WAL stream a credential on both Servers until the old stream handed over", async () => {
        const { apps, builds, compute, production } = await seed();
        // The database moved from the Apps Server to the other one: its stream there runs the new spec, and the one it
        // left on the Apps Server still holds WAL in its spool, which it uploads until its handover passed.
        await db().replica.update({ where: { id: `r-${production.app.id}` }, data: { serverId: builds.id } });
        const stream = (id: string, serverId: string, desiredState: "RUN" | "DRAIN") =>
            db().replica.create({
                data: {
                    id,
                    appId: production.app.id,
                    environmentId: production.app.environmentId ?? "",
                    serverId,
                    role: "BACKUP",
                    backupPolicyId: production.policy.id,
                    desiredState,
                },
            });
        await stream("r-stream-old", apps.id, "DRAIN");
        await stream("r-stream-new", builds.id, "RUN");

        expect(await computeCredentialsService.deliver(compute.id)).toEqual([]);
        for (const server of [apps, builds]) await agentWorkService.deliver(server.id);
        const wal = (server: Server) => opened(server).filter(({ consumer }) => consumer === "WAL");
        for (const server of [apps, builds])
            expect(wal(server)).toEqual([expect.objectContaining({ subject: production.policy.id })]);

        // The handover passed and the old stream went: the Apps Server's credential goes with it.
        await db().replica.delete({ where: { id: "r-stream-old" } });
        await computeCredentialsService.deliver(compute.id);
        await agentWorkService.deliver(apps.id);
        expect(wal(apps)).toEqual([]);
        expect(wal(builds)).toHaveLength(1);
    });

    it("renews a credential after 12 hours, and drops the credential of a consumer that went", async () => {
        const { apps, compute, production } = await seed();
        const start = new Date();
        await computeCredentialsService.deliver(compute.id, { now: start });
        await agentWorkService.deliver(apps.id);
        const first = apps.latest("storage.credentials");

        await computeCredentialsService.deliver(compute.id, { now: new Date(start.getTime() + 11 * HOUR) });
        await agentWorkService.deliver(apps.id);
        expect(apps.latest("storage.credentials")?.revision).toBe(first?.revision);

        await computeCredentialsService.deliver(compute.id, { now: new Date(start.getTime() + 12 * HOUR) });
        await agentWorkService.deliver(apps.id);
        const renewed = apps.latest("storage.credentials");
        expect(renewed?.revision).not.toBe(first?.revision);
        // Minted at the twelfth hour for 72 more; R2 signs to the second.
        const renewedAt = Math.floor((start.getTime() + 12 * HOUR) / 1000) * 1000;
        expect(credentialsOf(apps)[0]?.expiresAt).toBe(new Date(renewedAt + 72 * HOUR).toISOString());

        await db().backupPolicy.update({ where: { id: production.policy.id }, data: { enabled: false } });
        await computeCredentialsService.deliver(compute.id);
        await agentWorkService.deliver(apps.id);
        expect(credentialsOf(apps)).toEqual([]);
        expect(await db().computeCredential.count({ where: { consumer: "WAL" } })).toBe(0);
    });

    it("raises an Alert while a Server cannot take its renewal, and resolves it once it does", async () => {
        const { apps, compute } = await seed();
        const start = new Date();
        await computeCredentialsService.deliver(compute.id, { now: start });
        await agentWorkService.deliver(apps.id);
        const alerts = () => db().alert.findMany({ where: { kind: "COMPUTE_CREDENTIALS_EXPIRING", resolvedAt: null } });

        // The Server is away: renewals are minted, but it holds the first credential still.
        apps.reachable = false;
        for (const hours of [12, 24, 35]) {
            const now = new Date(start.getTime() + hours * HOUR);
            await computeCredentialsService.deliver(compute.id, { now });
            await agentWorkService.deliver(apps.id).catch(() => undefined);
            await computeCredentialsService.alertExpiring(now);
        }
        expect(await alerts()).toEqual([]);
        await computeCredentialsService.alertExpiring(new Date(start.getTime() + 37 * HOUR));
        const [alert] = await alerts();
        expect(alert).toMatchObject({ computeId: compute.id, subjectId: compute.id });
        expect(alert?.detail).toContain("Fastploy could not renew this Compute's storage credentials.");
        expect(alert?.detail).toContain("its PostgreSQL WAL streams");

        apps.reachable = true;
        await agentWorkService.deliver(apps.id);
        await computeCredentialsService.alertExpiring(new Date(start.getTime() + 37 * HOUR));
        expect(await alerts()).toEqual([]);
    });
});
