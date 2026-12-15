import { createHash } from "node:crypto";
import { CryptoUtils } from "../utils/crypto.utils";

const mocks = vi.hoisted(() => ({
    connectionFind: vi.fn(),
    connectionFindOrThrow: vi.fn(),
    connectionFindMany: vi.fn(),
    connectionFindFirst: vi.fn(),
    connectionCreate: vi.fn(),
    connectionUpdate: vi.fn(),
    connectionDelete: vi.fn(),
    requestCreate: vi.fn(),
    requestFind: vi.fn(),
    requestUpdateMany: vi.fn(),
    requestDeleteMany: vi.fn(),
    domainUpdateMany: vi.fn(),
    queryRaw: vi.fn(),
    exchange: vi.fn(),
    refresh: vi.fn(),
    revoke: vi.fn(),
    accounts: vi.fn(),
    zone: vi.fn(),
    zones: vi.fn(),
}));

vi.mock("../adapters/db.client", () => {
    const connection = {
        findUnique: mocks.connectionFind,
        findUniqueOrThrow: mocks.connectionFindOrThrow,
        findMany: mocks.connectionFindMany,
        findFirst: mocks.connectionFindFirst,
        create: mocks.connectionCreate,
        update: mocks.connectionUpdate,
        delete: mocks.connectionDelete,
    };
    const client = {
        cloudflareConnection: connection,
        cloudflareConnectRequest: {
            create: mocks.requestCreate,
            findUnique: mocks.requestFind,
            updateMany: mocks.requestUpdateMany,
            deleteMany: mocks.requestDeleteMany,
        },
        domain: { updateMany: mocks.domainUpdateMany },
        $transaction: vi.fn(async (work: unknown) =>
            typeof work === "function"
                ? work({ $queryRaw: mocks.queryRaw, cloudflareConnection: connection })
                : Promise.all(work as Promise<unknown>[]),
        ),
    };
    return { default: { client } };
});
vi.mock("../adapters/cloudflare-oauth.adapter", async (importOriginal) => {
    const original = await importOriginal<typeof import("../adapters/cloudflare-oauth.adapter")>();
    return {
        ...original,
        default: {
            isConfigured: () => true,
            pkce: () => ({ verifier: "verifier-1", challenge: "challenge-1" }),
            authorizeUrl: ({ state }: { state: string }) => `https://dash.cloudflare.test/consent?state=${state}`,
            exchangeCode: mocks.exchange,
            refresh: mocks.refresh,
            revoke: mocks.revoke,
        },
    };
});
vi.mock("../adapters/cloudflare-api.adapter", async (importOriginal) => ({
    ...(await importOriginal()),
    default: { accounts: mocks.accounts, zone: mocks.zone, zones: mocks.zones },
}));

import { CloudflareApiError } from "../adapters/cloudflare-api.adapter";
import { CloudflareGrantRevokedError } from "../adapters/cloudflare-oauth.adapter";
import { withLease } from "../utils/lease.utils";
import cloudflareConnectionService, {
    CloudflareConnectError,
    CloudflareScopeMissingError,
} from "./cloudflare-connection.service";

const session = { userId: "user-1", email: "owner@example.com", organizationId: "org-1", organizationRole: "owner" };
const tokens = {
    accessToken: "access-2",
    refreshToken: "refresh-2",
    expiresAt: new Date(Date.now() + 3_600_000),
    scopes: ["dns.write"],
};

function stored(overrides: Record<string, unknown> = {}) {
    return {
        id: "connection-1",
        organizationId: "org-1",
        accountIds: ["a1"],
        accountNames: ["One"],
        encryptedAccessToken: CryptoUtils.encrypt("access-1"),
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000),
        encryptedRefreshToken: CryptoUtils.encrypt("refresh-1"),
        scopes: [],
        connectedByUserId: "user-1",
        lastError: null,
        createdAt: new Date("2026-09-29T10:00:00Z"),
        ...overrides,
    };
}

describe("CloudflareConnectionService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_ENCRYPTION_KEY", "k".repeat(64));
        vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
        mocks.revoke.mockResolvedValue(undefined);
        mocks.requestUpdateMany.mockResolvedValue({ count: 1 });
        mocks.connectionFindMany.mockResolvedValue([]);
    });
    afterEach(() => vi.unstubAllEnvs());

    it("records a single-use request holding only the state's digest and the encrypted verifier", async () => {
        const url = await cloudflareConnectionService.startConnect(session);
        const state = new URL(url).searchParams.get("state") ?? "";
        const { data } = mocks.requestCreate.mock.calls[0][0];
        expect(data).toMatchObject({
            stateDigest: createHash("sha256").update(state).digest("hex"),
            organizationId: "org-1",
            userId: "user-1",
        });
        expect(CryptoUtils.decrypt(data.encryptedCodeVerifier)).toBe("verifier-1");
        expect(data.expiresAt.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
        expect(mocks.requestDeleteMany).toHaveBeenCalled();
    });

    it("refuses a request of another user, a used one and an expired one", async () => {
        const input = { state: "s".repeat(43), code: "code-1" };
        const request = {
            id: "request-1",
            userId: "user-1",
            organizationId: "org-1",
            consumedAt: null,
            expiresAt: new Date(Date.now() + 60_000),
            encryptedCodeVerifier: CryptoUtils.encrypt("verifier-1"),
        };
        const outcome = () =>
            cloudflareConnectionService.completeConnect(session, input).then(
                () => "connected",
                (error) => (error instanceof CloudflareConnectError ? error.outcome : error),
            );
        mocks.requestFind.mockResolvedValueOnce({ ...request, userId: "user-2" });
        await expect(outcome()).resolves.toBe("invalid");
        mocks.requestFind.mockResolvedValueOnce({ ...request, consumedAt: new Date() });
        await expect(outcome()).resolves.toBe("used");
        mocks.requestFind.mockResolvedValueOnce({ ...request, expiresAt: new Date(Date.now() - 1) });
        await expect(outcome()).resolves.toBe("expired");
        mocks.requestFind.mockResolvedValueOnce(request);
        mocks.requestUpdateMany.mockResolvedValueOnce({ count: 0 });
        await expect(outcome()).resolves.toBe("used");
        mocks.requestFind.mockResolvedValueOnce(request);
        mocks.exchange.mockRejectedValueOnce(new Error("invalid_grant"));
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        await expect(outcome()).resolves.toBe("failed");
        expect(mocks.connectionCreate).not.toHaveBeenCalled();
    });

    it("adds another login's grant beside the others, and replaces the same login's earlier one", async () => {
        mocks.requestFind.mockResolvedValue({
            id: "request-1",
            userId: "user-1",
            organizationId: "org-1",
            consumedAt: null,
            expiresAt: new Date(Date.now() + 60_000),
            encryptedCodeVerifier: CryptoUtils.encrypt("verifier-1"),
        });
        mocks.exchange.mockResolvedValue(tokens);
        mocks.connectionFindMany.mockResolvedValue([stored()]);
        const connect = () =>
            cloudflareConnectionService.completeConnect(session, { state: "s".repeat(43), code: "code-1" });

        mocks.accounts.mockResolvedValueOnce([{ id: "b1", name: "Two" }]);
        await connect();
        expect(mocks.exchange).toHaveBeenCalledWith({
            code: "code-1",
            verifier: "verifier-1",
            redirectUri: "https://app.fastploy.test/api/integrations/cloudflare/callback",
        });
        expect(mocks.accounts).toHaveBeenCalledWith("access-2");
        const { data } = mocks.connectionCreate.mock.calls[0][0];
        expect(CryptoUtils.decrypt(data.encryptedAccessToken)).toBe("access-2");
        expect(CryptoUtils.decrypt(data.encryptedRefreshToken)).toBe("refresh-2");
        expect(data).toMatchObject({
            organizationId: "org-1",
            accountIds: ["b1"],
            accountNames: ["Two"],
            connectedByUserId: "user-1",
            lastError: null,
            scopes: ["dns.write"],
        });
        expect(mocks.revoke).not.toHaveBeenCalled();

        mocks.accounts.mockResolvedValueOnce([
            { id: "a1", name: "One" },
            { id: "a2", name: "Three" },
        ]);
        await connect();
        expect(mocks.connectionCreate).toHaveBeenCalledTimes(1);
        expect(mocks.connectionUpdate).toHaveBeenCalledWith({
            where: { id: "connection-1" },
            data: expect.objectContaining({ accountIds: ["a1", "a2"], accountNames: ["One", "Three"] }),
        });
        expect(mocks.revoke).toHaveBeenCalledWith("refresh-1");
        expect(mocks.domainUpdateMany).not.toHaveBeenCalled();

        // The login chose fewer accounts: domains in the account it left out go back to manual records.
        mocks.connectionFindMany.mockResolvedValue([stored({ accountIds: ["a1", "a3"] })]);
        mocks.accounts.mockResolvedValueOnce([{ id: "a1", name: "One" }]);
        mocks.zones.mockResolvedValueOnce([
            { id: "z1", name: "one.com", account: { id: "a1", name: "One" } },
            { id: "z2", name: "other.com", account: { id: "a9", name: "Other" } },
        ]);
        await connect();
        expect(mocks.zones).toHaveBeenCalledWith("access-2");
        expect(mocks.domainUpdateMany).toHaveBeenCalledWith({
            where: { cloudflareConnectionId: "connection-1", cloudflareZoneId: { notIn: ["z1"] } },
            data: { cloudflareZoneId: null, cloudflareZoneName: null, cloudflareConnectionId: null },
        });

        // A failed release still connects: the domain reports Cloudflare's refusal when it syncs.
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.accounts.mockResolvedValueOnce([{ id: "a1", name: "One" }]);
        mocks.zones.mockRejectedValueOnce(new Error("Cloudflare is down"));
        await expect(connect()).resolves.toEqual({ returnPath: undefined });
    });

    it("returns a valid token as it is, and refreshes one about to expire under the connection's lease", async () => {
        mocks.connectionFind.mockResolvedValueOnce(stored());
        await expect(cloudflareConnectionService.accessToken("connection-1")).resolves.toBe("access-1");

        const expiring = stored({ accessTokenExpiresAt: new Date(Date.now() + 10_000) });
        mocks.connectionFind.mockResolvedValue(expiring);
        mocks.connectionFindOrThrow.mockResolvedValue(expiring);
        mocks.refresh.mockResolvedValue(tokens);
        const [first, second] = await Promise.all([
            cloudflareConnectionService.accessToken("connection-1"),
            cloudflareConnectionService.accessToken("connection-1"),
        ]);
        expect([first, second]).toEqual(["access-2", "access-2"]);
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
        expect(mocks.refresh).toHaveBeenCalledWith("refresh-1");
        expect(withLease).toHaveBeenCalledExactlyOnceWith(
            "fastploy:cloudflare-refresh:connection-1",
            expect.any(Function),
        );
        // No row lock: Cloudflare answers with no transaction open.
        expect(mocks.queryRaw).not.toHaveBeenCalled();
        expect(CryptoUtils.decrypt(mocks.connectionUpdate.mock.calls[0][0].data.encryptedRefreshToken)).toBe(
            "refresh-2",
        );

        // Another process refreshed while this one waited for the lease: its token is reused.
        mocks.connectionFindOrThrow.mockResolvedValueOnce(stored());
        await expect(cloudflareConnectionService.accessToken("connection-1")).resolves.toBe("access-1");
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
    });

    it("keeps the grant's scopes when Cloudflare's refresh answer names none", async () => {
        const expiring = stored({
            accessTokenExpiresAt: new Date(Date.now() - 1),
            scopes: ["dns.write", "cache.purge"],
        });
        mocks.connectionFind.mockResolvedValue(expiring);
        mocks.connectionFindOrThrow.mockResolvedValue(expiring);
        mocks.refresh.mockResolvedValueOnce({ ...tokens, scopes: [] });
        await cloudflareConnectionService.accessToken("connection-1");
        expect(mocks.connectionUpdate.mock.calls[0][0].data.scopes).toEqual(["dns.write", "cache.purge"]);
        mocks.refresh.mockResolvedValueOnce({ ...tokens, scopes: ["dns.write"] });
        await cloudflareConnectionService.accessToken("connection-1");
        expect(mocks.connectionUpdate.mock.calls[1][0].data.scopes).toEqual(["dns.write"]);
    });

    it("hands out a token for an optional scope only when the grant holds it", async () => {
        mocks.connectionFind.mockResolvedValue(stored({ scopes: ["dns.write", "cache.purge"] }));
        await expect(cloudflareConnectionService.scopedToken("connection-1", "cache.purge")).resolves.toBe("access-1");
        const missing = await cloudflareConnectionService
            .scopedToken("connection-1", "analytics.read")
            .catch((error: unknown) => error);
        expect(missing).toBeInstanceOf(CloudflareScopeMissingError);
        expect(missing).toMatchObject({
            scope: "analytics.read",
            message: "Reconnect Cloudflare to allow showing traffic analytics.",
        });
    });

    it("records a revoked grant so nothing retries it, and refuses without a connection", async () => {
        const expiring = stored({ accessTokenExpiresAt: new Date(Date.now() - 1) });
        mocks.connectionFind.mockResolvedValueOnce(expiring);
        mocks.connectionFindOrThrow.mockResolvedValueOnce(expiring);
        mocks.refresh.mockRejectedValueOnce(new CloudflareGrantRevokedError());
        await expect(cloudflareConnectionService.accessToken("connection-1")).rejects.toThrow(
            "Connect Cloudflare again",
        );
        expect(mocks.connectionUpdate).toHaveBeenCalledWith({
            where: { id: "connection-1" },
            data: { lastError: expect.stringContaining("Connect Cloudflare again") },
        });
        mocks.connectionFind.mockResolvedValueOnce(stored({ lastError: "Revoked." }));
        await expect(cloudflareConnectionService.accessToken("connection-1")).rejects.toThrow("Revoked.");
        // Another process found it revoked while this one waited for the lease: nothing asks Cloudflare again.
        mocks.connectionFind.mockResolvedValueOnce(expiring);
        mocks.connectionFindOrThrow.mockResolvedValueOnce(
            stored({ accessTokenExpiresAt: expiring.accessTokenExpiresAt, lastError: "Revoked meanwhile." }),
        );
        await expect(cloudflareConnectionService.accessToken("connection-1")).rejects.toThrow("Revoked meanwhile.");
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
        mocks.connectionFind.mockResolvedValueOnce(null);
        await expect(cloudflareConnectionService.accessToken("connection-1")).rejects.toThrow("Connect Cloudflare");
    });

    it("finds a domain's zone in the first connection that has it, walking up to the registrable domain", async () => {
        mocks.connectionFindMany.mockResolvedValue([stored(), stored({ id: "connection-2" })]);
        mocks.connectionFind.mockImplementation(async ({ where }: { where: { id: string } }) =>
            stored({ id: where.id, encryptedAccessToken: CryptoUtils.encrypt(`access-${where.id}`) }),
        );
        mocks.zone.mockImplementation(async (token: string, name: string) =>
            token === "access-connection-2" && name === "example.co.uk"
                ? { id: "z1", name, account: { id: "a1", name: "One" } }
                : undefined,
        );
        await expect(cloudflareConnectionService.zoneFor("org-1", "eu.apps.example.co.uk")).resolves.toEqual({
            zone: expect.objectContaining({ id: "z1" }),
            connectionId: "connection-2",
        });
        expect(mocks.connectionFindMany).toHaveBeenCalledWith({
            where: { organizationId: "org-1", lastError: null },
            orderBy: { createdAt: "asc" },
        });
        expect(mocks.zone.mock.calls.map(([token, name]) => `${token} ${name}`)).toEqual([
            "access-connection-1 eu.apps.example.co.uk",
            "access-connection-1 apps.example.co.uk",
            "access-connection-1 example.co.uk",
            "access-connection-2 eu.apps.example.co.uk",
            "access-connection-2 apps.example.co.uk",
            "access-connection-2 example.co.uk",
        ]);
        mocks.zone.mockClear();
        await expect(cloudflareConnectionService.zoneFor("org-1", "other.com")).resolves.toBeUndefined();
        expect(mocks.zone).toHaveBeenCalledTimes(2);
        // A zone in an account the connection no longer uses is not its to manage.
        mocks.connectionFindMany.mockResolvedValueOnce([stored({ id: "connection-2", accountIds: ["a2"] })]);
        await expect(cloudflareConnectionService.zoneFor("org-1", "example.co.uk")).resolves.toBeUndefined();
        mocks.connectionFindMany.mockResolvedValue([]);
        await expect(cloudflareConnectionService.zoneFor("org-1", "example.co.uk")).resolves.toBeUndefined();
        await expect(cloudflareConnectionService.offer("org-1")).resolves.toBe("connect");
    });

    it("lists every active zone the connections' accounts hold, each once and in order, skipping a refused connection", async () => {
        mocks.connectionFindMany.mockResolvedValue([
            stored(),
            stored({ id: "connection-2", accountIds: ["b1"], accountNames: ["Two"] }),
            stored({ id: "connection-3", accountIds: ["c1"], accountNames: ["Three"] }),
            stored({ id: "connection-4", accountIds: ["d1"], accountNames: ["Four"], lastError: "Revoked." }),
        ]);
        mocks.connectionFind.mockImplementation(async ({ where }: { where: { id: string } }) =>
            stored({ id: where.id, encryptedAccessToken: CryptoUtils.encrypt(`access-${where.id}`) }),
        );
        const zone = (name: string, account: string) => ({ id: name, name, account: { id: account, name: account } });
        mocks.zones.mockImplementation(async (token: string) => {
            if (token === "access-connection-3") throw new CloudflareGrantRevokedError();
            return token === "access-connection-1"
                ? [zone("Shop.example", "a1"), zone("unused.example", "z9")]
                : [zone("shop.example", "b1"), zone("blog.example", "b1")];
        });
        await expect(cloudflareConnectionService.zones("org-1")).resolves.toEqual({
            zones: [
                { ...zone("blog.example", "b1"), connectionId: "connection-2" },
                { ...zone("Shop.example", "a1"), name: "shop.example", connectionId: "connection-1" },
            ],
            refused: [
                { accounts: ["Three"], message: new CloudflareGrantRevokedError().message, reconnect: true },
                { accounts: ["Four"], message: "Revoked.", reconnect: true },
            ],
        });
        expect(mocks.zones).toHaveBeenCalledWith("access-connection-1", { active: true });
    });

    it("hands out a token for an account only from the connection that reaches it", async () => {
        mocks.connectionFindMany.mockResolvedValue([stored(), stored({ id: "connection-2", accountIds: ["b1"] })]);
        mocks.connectionFind.mockImplementation(async ({ where }: { where: { id: string } }) =>
            stored({ id: where.id, encryptedAccessToken: CryptoUtils.encrypt(`access-${where.id}`) }),
        );
        await expect(cloudflareConnectionService.accountToken("org-1", "b1")).resolves.toBe("access-connection-2");
        await expect(cloudflareConnectionService.accountConnection("org-1", "b1")).resolves.toEqual({
            id: "connection-2",
            scopes: [],
        });
        await expect(cloudflareConnectionService.accountToken("org-1", "z9")).rejects.toThrow("do not reach");
        await expect(cloudflareConnectionService.offer("org-1")).resolves.toBe("add");
    });

    it("prefers the login whose grant holds a scope when two reach the account", async () => {
        mocks.connectionFindMany.mockResolvedValue([
            stored({ id: "connection-1", accountIds: ["a1"], scopes: ["dns.write"] }),
            stored({ id: "connection-2", accountIds: ["a1"], scopes: ["dns.write", "account-api-tokens.write"] }),
        ]);
        await expect(cloudflareConnectionService.accountConnection("org-1", "a1")).resolves.toMatchObject({
            id: "connection-1",
        });
        await expect(
            cloudflareConnectionService.accountConnection("org-1", "a1", "account-api-tokens.write"),
        ).resolves.toMatchObject({ id: "connection-2" });
        // Without one that holds it, the first still answers, and the scope check says what is missing.
        await expect(
            cloudflareConnectionService.accountConnection("org-1", "a1", "cache.purge"),
        ).resolves.toMatchObject({ id: "connection-1" });
    });

    it("shows every connection with the accounts it reaches now, or why it cannot", async () => {
        mocks.connectionFindMany.mockResolvedValueOnce([
            {
                ...stored({
                    accountIds: ["a1", "a2", "a3"],
                    accountNames: ["One", "Two", "Three"],
                    scopes: ["dns.write", "zone-settings.read", "analytics.read", "cache.purge"],
                }),
                connectedBy: { name: "Alex", email: "m@x" },
                domains: [{ name: "one.com" }],
            },
            { ...stored({ id: "connection-2", lastError: "Revoked." }), connectedBy: null, domains: [] },
            { ...stored({ id: "connection-3" }), connectedBy: { name: "", email: "e@x" }, domains: [] },
        ]);
        mocks.connectionFind.mockImplementation(async ({ where }: { where: { id: string } }) =>
            stored({ id: where.id }),
        );
        mocks.accounts
            .mockResolvedValueOnce([
                { id: "a1", name: "One" },
                { id: "a2", name: "Two" },
                { id: "a4", name: "Disconnected earlier" },
            ])
            .mockRejectedValueOnce(new Error("Cloudflare is down"));
        await expect(cloudflareConnectionService.getView("org-1")).resolves.toEqual({
            available: true,
            connections: [
                {
                    id: "connection-1",
                    accounts: [
                        { id: "a1", name: "One" },
                        { id: "a2", name: "Two" },
                    ],
                    domains: ["one.com"],
                    connectedBy: "Alex",
                    connectedAt: "2026-09-29T10:00:00.000Z",
                    problem: null,
                    reconnect: false,
                    // A grant made without some optional scopes says what reconnecting would allow.
                    missingScopes: ["zone-settings.write", "account-api-tokens.write"],
                    scopesUnknown: false,
                },
                // A connection Cloudflare refuses keeps the names it last had, so the row says which login it is.
                expect.objectContaining({
                    id: "connection-2",
                    accounts: [{ id: "a1", name: "One" }],
                    problem: "Revoked.",
                    reconnect: true,
                    connectedBy: null,
                    // Stored without scopes: Cloudflare did not say which it granted.
                    scopesUnknown: true,
                }),
                expect.objectContaining({
                    id: "connection-3",
                    accounts: [{ id: "a1", name: "One" }],
                    problem:
                        "Cloudflare did not answer just now (Cloudflare is down). The connection still stands; reload the page to check again.",
                    reconnect: false,
                    connectedBy: "e@x",
                }),
            ],
        });
        // Accounts the connection lost are dropped from its row; one it was told to stop using stays out.
        expect(mocks.connectionUpdate).toHaveBeenCalledTimes(1);
        expect(mocks.connectionUpdate).toHaveBeenCalledWith({
            where: { id: "connection-1" },
            data: { accountIds: ["a1", "a2"], accountNames: ["One", "Two"] },
        });
    });

    it("keeps the account names in step with Cloudflare, writing only when one changed", async () => {
        mocks.connectionFindMany.mockResolvedValue([
            { ...stored({ accountIds: ["a1", "a2"], accountNames: ["One", ""] }), connectedBy: null, domains: [] },
        ]);
        mocks.connectionFind.mockResolvedValue(stored());
        const named = [
            { id: "a1", name: "One" },
            { id: "a2", name: "Two" },
        ];
        // A connection made before names were kept learns them the first time Cloudflare answers.
        mocks.accounts.mockResolvedValueOnce(named);
        await cloudflareConnectionService.getView("org-1");
        expect(mocks.connectionUpdate).toHaveBeenCalledWith({
            where: { id: "connection-1" },
            data: { accountIds: ["a1", "a2"], accountNames: ["One", "Two"] },
        });

        mocks.connectionUpdate.mockClear();
        mocks.connectionFindMany.mockResolvedValue([
            { ...stored({ accountIds: ["a1", "a2"], accountNames: ["One", "Two"] }), connectedBy: null, domains: [] },
        ]);
        mocks.accounts.mockResolvedValueOnce(named);
        await cloudflareConnectionService.getView("org-1");
        expect(mocks.connectionUpdate).not.toHaveBeenCalled();
    });

    it("asks to reconnect only when Cloudflare revoked the grant or refuses its token", async () => {
        mocks.connectionFindMany.mockResolvedValue([{ ...stored(), connectedBy: null, domains: [] }]);
        mocks.connectionFind.mockResolvedValue(stored());
        const problem = async (error: unknown) => {
            mocks.accounts.mockRejectedValueOnce(error);
            const [connection] = (await cloudflareConnectionService.getView("org-1")).connections;
            return { problem: connection.problem, reconnect: connection.reconnect };
        };

        await expect(problem(new CloudflareGrantRevokedError())).resolves.toEqual({
            problem: "Cloudflare no longer accepts this connection. Connect Cloudflare again.",
            reconnect: true,
        });
        await expect(problem(new CloudflareApiError(401, 10000, "Authentication error"))).resolves.toEqual({
            problem: "Cloudflare no longer accepts this connection. Connect Cloudflare again.",
            reconnect: true,
        });
        // An outage, a rate limit or a timeout leaves the grant standing.
        await expect(problem(new CloudflareApiError(503, undefined, undefined))).resolves.toMatchObject({
            problem: expect.stringMatching(
                /^Cloudflare did not answer just now \(Cloudflare request failed \(HTTP 503\)\)/,
            ),
            reconnect: false,
        });
        await expect(problem("socket hang up")).resolves.toEqual({
            problem: "Cloudflare did not answer just now. The connection still stands; reload the page to check again.",
            reconnect: false,
        });
    });

    it("revokes one grant and hands its domains back to manual records on disconnect", async () => {
        mocks.connectionFindFirst.mockResolvedValueOnce(null);
        await expect(cloudflareConnectionService.disconnect("org-1", "connection-9")).rejects.toThrow("does not exist");
        expect(mocks.connectionFindFirst).toHaveBeenCalledWith({
            where: { id: "connection-9", organizationId: "org-1" },
        });
        mocks.connectionFindFirst.mockResolvedValueOnce(stored());
        mocks.revoke.mockRejectedValueOnce(new Error("offline"));
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        await cloudflareConnectionService.disconnect("org-1", "connection-1");
        expect(mocks.revoke).toHaveBeenCalledWith("refresh-1");
        expect(mocks.domainUpdateMany).toHaveBeenCalledWith({
            where: { cloudflareConnectionId: "connection-1" },
            data: { cloudflareZoneId: null, cloudflareZoneName: null, cloudflareConnectionId: null },
        });
        expect(mocks.connectionDelete).toHaveBeenCalledWith({ where: { id: "connection-1" } });
    });

    it("stops using one account of a login, and disconnects the login with its last account", async () => {
        mocks.connectionFind.mockResolvedValue(stored());
        mocks.connectionFindFirst.mockResolvedValue(stored({ accountIds: ["a1", "a2"], accountNames: ["One", "Two"] }));
        await expect(cloudflareConnectionService.disconnectAccount("org-1", "connection-1", "z9")).rejects.toThrow(
            "not connected",
        );
        mocks.zones.mockResolvedValueOnce([
            { id: "z1", name: "one.com", account: { id: "a1", name: "One" } },
            { id: "z2", name: "two.com", account: { id: "a2", name: "Two" } },
        ]);
        await cloudflareConnectionService.disconnectAccount("org-1", "connection-1", "a2");
        expect(mocks.zones).toHaveBeenCalledWith("access-1");
        expect(mocks.domainUpdateMany).toHaveBeenCalledWith({
            where: { cloudflareConnectionId: "connection-1", cloudflareZoneId: { notIn: ["z1"] } },
            data: { cloudflareZoneId: null, cloudflareZoneName: null, cloudflareConnectionId: null },
        });
        expect(mocks.connectionUpdate).toHaveBeenCalledWith({
            where: { id: "connection-1" },
            data: { accountIds: ["a1"], accountNames: ["One"] },
        });
        // Cloudflare cannot take one account out of a grant: the grant stands for the others.
        expect(mocks.revoke).not.toHaveBeenCalled();

        mocks.connectionFindFirst.mockResolvedValue(stored());
        await cloudflareConnectionService.disconnectAccount("org-1", "connection-1", "a1");
        expect(mocks.revoke).toHaveBeenCalledWith("refresh-1");
        expect(mocks.connectionDelete).toHaveBeenCalledWith({ where: { id: "connection-1" } });
    });
});
