import { connectionsIdleInTransaction } from "@/__tests__/pg-activity.utils";
import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import { CloudflareGrantRevokedError } from "@/server/adapters/cloudflare-oauth.adapter";
import dataAccess from "@/server/adapters/db.client";
import cloudflareConnectionService from "@/server/connections/cloudflare-connection.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import type { UserSession } from "@/shared/model/sim-session.model";

const mocks = vi.hoisted(() => ({ exchange: vi.fn(), refresh: vi.fn(), revoke: vi.fn(), accounts: vi.fn() }));
vi.mock("@/server/adapters/cloudflare-api.adapter", () => ({ default: { accounts: mocks.accounts } }));
vi.mock("@/server/adapters/cloudflare-oauth.adapter", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/server/adapters/cloudflare-oauth.adapter")>();
    return {
        ...original,
        default: {
            isConfigured: () => true,
            pkce: () => original.default.pkce(),
            authorizeUrl: ({ state }: { state: string }) => `https://dash.cloudflare.test/consent?state=${state}`,
            exchangeCode: mocks.exchange,
            refresh: mocks.refresh,
            revoke: mocks.revoke,
        },
    };
});

describe("Cloudflare connection with PostgreSQL", () => {
    createPrismaTestContext("cloudflare-connection");

    beforeEach(() => {
        vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
        mocks.exchange.mockReset();
        mocks.refresh.mockReset();
        mocks.revoke.mockReset().mockResolvedValue(undefined);
        mocks.accounts.mockReset().mockResolvedValue([{ id: "account-1", name: "One" }]);
    });
    afterEach(() => vi.unstubAllEnvs());

    async function connect(returnPath?: string) {
        const { organization } = await createTestOrganizationAndCompute("cloudflare");
        const email = `owner-${crypto.randomUUID()}@example.com`;
        const user = await dataAccess.client.user.create({
            data: { id: crypto.randomUUID(), name: "Owner", email, emailVerified: true },
        });
        const session: UserSession = {
            userId: user.id,
            email,
            organizationId: organization.id,
            organizationRole: "owner",
        };
        const state =
            new URL(await cloudflareConnectionService.startConnect(session, returnPath)).searchParams.get("state") ??
            "";
        mocks.exchange.mockResolvedValue({
            accessToken: "access-1",
            refreshToken: "refresh-1",
            expiresAt: new Date(Date.now() - 1_000),
            scopes: ["dns.write"],
        });
        const { returnPath: returned } = await cloudflareConnectionService.completeConnect(session, {
            state,
            code: "code-1",
        });
        return { session, state, returned };
    }

    it("returns to the page the connect started from, and to Integrations without one", async () => {
        await expect(connect("/project/p/app/a?tabName=settings")).resolves.toMatchObject({
            returned: "/project/p/app/a?tabName=settings",
        });
        await expect(connect()).resolves.toMatchObject({ returned: null });
    });

    it("stores the grant once, and a second use of the same request is refused", async () => {
        const { session, state } = await connect();
        const stored = await dataAccess.client.cloudflareConnection.findFirstOrThrow({
            where: { organizationId: session.organizationId },
        });
        expect(stored.accountIds).toEqual(["account-1"]);
        expect(stored.encryptedAccessToken).not.toContain("access-1");
        expect(CryptoUtils.decrypt(stored.encryptedRefreshToken)).toBe("refresh-1");
        await expect(cloudflareConnectionService.completeConnect(session, { state, code: "code-1" })).rejects.toThrow(
            "used",
        );
    });

    /** Makes the stored access token one that expired, so the next request refreshes it. */
    async function expiredConnection() {
        const { session } = await connect();
        const { id } = await dataAccess.client.cloudflareConnection.findFirstOrThrow({
            where: { organizationId: session.organizationId },
        });
        await dataAccess.client.cloudflareConnection.update({
            where: { id },
            data: { accessTokenExpiresAt: new Date(Date.now() - 1_000) },
        });
        return id;
    }

    it("refreshes an expired token once under the connection's lease, even when several processes ask at once", async () => {
        const id = await expiredConnection();
        const idleWhileCloudflareAnswers: string[][] = [];
        mocks.refresh.mockImplementation(async () => {
            idleWhileCloudflareAnswers.push(await connectionsIdleInTransaction());
            await new Promise((resolve) => setTimeout(resolve, 50));
            return {
                accessToken: "access-2",
                refreshToken: "refresh-2",
                expiresAt: new Date(Date.now() + 3_600_000),
                scopes: ["dns.write"],
            };
        });

        // Two copies of the service stand for two processes: neither knows the other is refreshing.
        const otherProcess = Object.create(Object.getPrototypeOf(cloudflareConnectionService), {
            refreshing: { value: new Map() },
        }) as typeof cloudflareConnectionService;
        const tokens = await Promise.all([cloudflareConnectionService.accessToken(id), otherProcess.accessToken(id)]);

        expect(tokens).toEqual(["access-2", "access-2"]);
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
        // No transaction, nor the row lock it held, stays open while Cloudflare answers.
        expect(idleWhileCloudflareAnswers).toEqual([[]]);
        const stored = await dataAccess.client.cloudflareConnection.findUniqueOrThrow({ where: { id } });
        expect(CryptoUtils.decrypt(stored.encryptedRefreshToken)).toBe("refresh-2");
        await expect(cloudflareConnectionService.accessToken(id)).resolves.toBe("access-2");
    });

    it("records a grant Cloudflare revoked, so no process asks again", async () => {
        const id = await expiredConnection();
        mocks.refresh.mockRejectedValue(new CloudflareGrantRevokedError());

        await expect(cloudflareConnectionService.accessToken(id)).rejects.toBeInstanceOf(CloudflareGrantRevokedError);

        const stored = await dataAccess.client.cloudflareConnection.findUniqueOrThrow({ where: { id } });
        expect(stored.lastError).toBe(new CloudflareGrantRevokedError().message);
        await expect(cloudflareConnectionService.accessToken(id)).rejects.toThrow(stored.lastError ?? "");
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
    });

    it("keeps a second Cloudflare login beside the first, and disconnects only the one asked", async () => {
        const { session } = await connect();
        const first = await dataAccess.client.cloudflareConnection.findFirstOrThrow({
            where: { organizationId: session.organizationId },
        });
        mocks.accounts.mockResolvedValue([{ id: "account-2", name: "Two" }]);
        const state = new URL(await cloudflareConnectionService.startConnect(session)).searchParams.get("state") ?? "";
        await cloudflareConnectionService.completeConnect(session, { state, code: "code-2" });
        const connections = await dataAccess.client.cloudflareConnection.findMany({
            where: { organizationId: session.organizationId },
            orderBy: { createdAt: "asc" },
        });
        expect(connections.map(({ accountIds }) => accountIds)).toEqual([["account-1"], ["account-2"]]);

        const [managed, other] = await Promise.all(
            [first.id, connections[1].id].map((cloudflareConnectionId, index) =>
                dataAccess.client.domain.create({
                    data: {
                        organizationId: session.organizationId,
                        name: `example-${index}.com`,
                        cloudflareZoneId: `zone-${index}`,
                        cloudflareConnectionId,
                    },
                }),
            ),
        );
        await cloudflareConnectionService.disconnect(session.organizationId, first.id);
        expect(mocks.revoke).toHaveBeenCalledWith("refresh-1");
        await expect(dataAccess.client.domain.findUniqueOrThrow({ where: { id: managed.id } })).resolves.toMatchObject({
            cloudflareZoneId: null,
            cloudflareConnectionId: null,
        });
        await expect(dataAccess.client.domain.findUniqueOrThrow({ where: { id: other.id } })).resolves.toMatchObject({
            cloudflareZoneId: "zone-1",
            cloudflareConnectionId: connections[1].id,
        });
        await expect(cloudflareConnectionService.offer(session.organizationId)).resolves.toBe("add");
    });
});
