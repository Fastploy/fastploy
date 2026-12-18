const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    list: vi.fn(),
    dnsRecords: vi.fn(),
    computes: vi.fn(async () => [] as unknown[]),
    appDomains: vi.fn(async () => [] as unknown[]),
    sslReading: vi.fn(async (_domain: unknown) => ({ mode: undefined as string | undefined, refused: false })),
    verify: vi.fn(),
    serveEverySubdomain: vi.fn(),
    zones: vi.fn(),
    challengeHolder: vi.fn(),
    addDomain: vi.fn(),
    domainNames: vi.fn(),
    syncAppDomain: vi.fn(),
    signIn: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            compute: { findMany: mocks.computes },
            appDomain: { findMany: mocks.appDomains },
            domain: { findMany: mocks.domainNames },
        },
    },
}));
vi.mock("@/server/domains/generated-domain.service", () => ({
    default: { platformDomain: () => "fastploy.app", computeTarget: (id: string) => `${id}.fastploy.app` },
}));
vi.mock("@/server/connections/cloudflare-connection.service", () => ({
    default: { offer: async () => "add", zones: mocks.zones },
}));
vi.mock("@/server/domains/cloudflare-domain.service", () => ({
    default: { sslReading: mocks.sslReading, challengeHolder: mocks.challengeHolder },
}));
vi.mock("@/server/domains/domain.service", () => ({
    default: {
        list: mocks.list,
        dnsRecords: mocks.dnsRecords,
        verify: mocks.verify,
        serveEverySubdomain: mocks.serveEverySubdomain,
        add: mocks.addDomain,
    },
}));
vi.mock("@/server/domains/app-domain.service", () => ({ default: { sync: mocks.syncAppDomain } }));
vi.mock("@/server/domains/route-access.service", () => ({ default: { signIn: mocks.signIn } }));

import { ForbiddenException, ServiceException } from "@/shared/model/service.exception.model";
import { appRoutesUnderTest, TEST_SESSION } from "./app-routes-test.utils";
import { domainRoutes } from "./domains.routes";

const call = appRoutesUnderTest(domainRoutes);

const domain = (name: string, patch: object = {}) => ({
    id: name,
    name,
    status: "VERIFIED",
    statusMessage: null,
    computeId: "compute-1",
    cloudflareZoneId: null,
    cloudflareConnection: null,
    cloudflareRetrying: false,
    appDomains: [],
    ...patch,
});
type Row = {
    name: string;
    checking?: boolean;
    dnsError: string | null;
    records: unknown[];
    cloudflare: { refused: boolean } | null;
};
const names = (rows: unknown) =>
    (rows as Row[]).map(({ name, checking, dnsError, records, cloudflare }) =>
        [name, checking ? "checking" : (dnsError ?? `${records.length} records`), cloudflare?.refused ? "refused" : ""]
            .filter(Boolean)
            .join(": "),
    );

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: {}, subject: {} });
});

describe("the Domains page on /api/app", () => {
    it("lists every domain at once, then keeps each one when its DNS cannot be read, and says why", async () => {
        mocks.list.mockResolvedValue([domain("a.example"), domain("b.example"), domain("c.example")]);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.dnsRecords.mockImplementation(async ({ name }: { name: string }) => {
            if (name === "b.example")
                throw new ServiceException("This Compute needs a public IPv4 address before it can serve web traffic.");
            if (name === "c.example") throw new Error("SERVFAIL");
            return [{ purpose: "TRAFFIC", type: "A", name: `*.${name}`, value: "1.1.1.1", state: "FOUND" }];
        });
        const listed = await call("GET", "/domains");
        expect(names((listed.body as { domains: unknown }).domains)).toEqual([
            "a.example: checking",
            "b.example: checking",
            "c.example: checking",
        ]);
        expect(mocks.list).toHaveBeenCalledWith(TEST_SESSION.organizationId);
        const checked = await call("GET", "/domains/checked");
        expect(names(checked.body)).toEqual([
            "a.example: 1 records",
            "b.example: This Compute needs a public IPv4 address before it can serve web traffic.",
            "c.example: Fastploy could not read this domain's DNS just now. Reload the page to check again.",
        ]);
    });

    it("lists each labelled Compute's built-in domain with the hostnames of its Apps, and offers another account", async () => {
        mocks.list.mockResolvedValue([]);
        mocks.computes.mockResolvedValue([
            { id: "compute-1", name: "Production", addressLabel: "acme" },
            { id: "compute-2", name: "Spare", addressLabel: null },
        ]);
        const appDomain = (computeId: string, hostname: string, pathPrefix = "/") => ({
            id: `${hostname}${pathPrefix}`,
            hostname,
            pathPrefix,
            status: "ACTIVE",
            statusMessage: null,
            app: { id: "app", name: "Web", projectId: "shop", environmentId: "production", environment: { computeId } },
        });
        mocks.appDomains.mockResolvedValue([
            appDomain("compute-1", "web.acme.fastploy.app"),
            appDomain("compute-1", "web.acme.fastploy.app", "/api"),
            appDomain("compute-9", "elsewhere.fastploy.app"),
        ]);
        const { body } = await call("GET", "/domains");
        expect(body).toMatchObject({
            builtIn: [
                {
                    computeId: "compute-1",
                    name: "acme.fastploy.app",
                    appDomains: [
                        {
                            address: "web.acme.fastploy.app",
                            app: { id: "app", name: "Web", projectId: "shop", environmentId: "production" },
                        },
                        { address: "web.acme.fastploy.app/api" },
                    ],
                },
            ],
            computes: [
                { id: "compute-1", name: "Production" },
                { id: "compute-2", name: "Spare" },
            ],
            offerCloudflare: "add",
        });
        expect(mocks.appDomains).toHaveBeenCalledWith(
            // A deleted App's hostnames leave the page as its deletion starts.
            expect.objectContaining({
                where: { domainId: null, app: { project: { organizationId: "org-1" }, deletionStatus: null } },
            }),
        );
    });

    it("marks the domains whose Cloudflare connection is refused, stored or found by their SSL read", async () => {
        const managed = (name: string, lastError: string | null, scopes: string[] = []) =>
            domain(name, { cloudflareZoneId: `zone-${name}`, cloudflareConnection: { lastError, scopes } });
        mocks.list.mockResolvedValue([
            managed("revoked.example", "Cloudflare revoked this connection."),
            managed("refused.example", null),
            managed("fine.example", null, ["dns.write", "zone-settings.write"]),
        ]);
        mocks.dnsRecords.mockResolvedValue([]);
        mocks.sslReading.mockImplementation(async (read: unknown) => ({
            mode: undefined,
            refused: (read as { name: string }).name === "refused.example",
        }));
        const { body } = await call("GET", "/domains");
        expect(names((body as { domains: unknown }).domains)).toEqual([
            "revoked.example: checking: refused",
            "refused.example: checking",
            "fine.example: checking",
        ]);
        const checked = (await call("GET", "/domains/checked")).body as { cloudflare: { sslWritable: boolean } }[];
        expect(names(checked)).toEqual([
            "revoked.example: 0 records: refused",
            "refused.example: 0 records: refused",
            "fine.example: 0 records",
        ]);
        // Only a grant with Zone Settings Write may set the zone's SSL/TLS mode.
        expect(checked.map(({ cloudflare }) => cloudflare.sslWritable)).toEqual([false, false, true]);
        expect(mocks.sslReading).toHaveBeenCalledTimes(3);
    });

    it("verifies a domain and checks its hostnames, and says where they point after a move", async () => {
        mocks.verify.mockResolvedValue({ id: "d-1", name: "example.com", status: "VERIFIED", statusMessage: null });
        mocks.appDomains.mockResolvedValue([{ id: "r-1" }]);
        mocks.syncAppDomain.mockResolvedValue({});
        const verified = await call("POST", "/domains/d-1/verify", {});
        expect(verified.body).toEqual({ status: "VERIFIED", name: "example.com", statusMessage: null });
        expect(mocks.appDomains).toHaveBeenCalledWith({ where: { domainId: "d-1" }, select: { id: true } });
        expect(mocks.syncAppDomain).toHaveBeenCalledWith("r-1");

        const served = (computeId: string | null, cloudflareZoneId: string | null = null) =>
            mocks.serveEverySubdomain.mockResolvedValueOnce({ name: "example.com", computeId, cloudflareZoneId });
        const serve = async (computeId: string | null) =>
            (await call("POST", "/domains/d-1/every-subdomain", { computeId })).body;
        served("compute-2");
        await expect(serve("compute-2")).resolves.toEqual({
            message: "Add *.example.com → compute-2.fastploy.app at your DNS provider to serve every subdomain",
        });
        expect(mocks.serveEverySubdomain).toHaveBeenCalledWith("org-1", "d-1", "compute-2");
        served("compute-2", "zone-1");
        await expect(serve("compute-2")).resolves.toEqual({ message: "Every subdomain of example.com is served" });
        served(null);
        await expect(serve(null)).resolves.toEqual({
            message: "Only the hostnames your Apps use on example.com are served",
        });
    });

    it("lists the Cloudflare zones it can add, never the platform's own, each marked when adding it would fight", async () => {
        const zone = (name: string) => ({ id: name, name, account: { id: "a1", name: "Acme" }, connectionId: "c1" });
        const refused = { accounts: ["Old"], message: "Revoked.", reconnect: true };
        mocks.zones.mockResolvedValue({
            zones: [
                zone("apps.fastploy.app"),
                zone("blog.example"),
                zone("example.com"),
                zone("fastploy.app"),
                zone("other.example"),
                zone("shop.example"),
                zone("taken.example"),
            ],
            refused: [refused],
        });
        mocks.domainNames.mockImplementation(async ({ where }) =>
            where.organizationId === "org-1" ? [{ name: "example.com" }] : [{ name: "other.example" }],
        );
        mocks.challengeHolder.mockImplementation(
            async (_connection: string, { name }: { name: string }) =>
                ({ "blog.example": "OTHER", "taken.example": "FASTPLOY" })[name] ?? null,
        );
        expect((await call("GET", "/domains/cloudflare-zones")).body).toEqual({
            zones: [
                { name: "blog.example", account: "Acme", added: false, note: "REPLACES_CHALLENGE" },
                { name: "example.com", account: "Acme", added: true, note: null },
                { name: "other.example", account: "Acme", added: false, note: "OTHER_ORGANIZATION" },
                { name: "shop.example", account: "Acme", added: false, note: null },
                { name: "taken.example", account: "Acme", added: false, note: "OTHER_ORGANIZATION" },
            ],
            refused: [refused],
        });
        expect(mocks.zones).toHaveBeenCalledWith("org-1");
        // Only the zones that need a look are read.
        expect(mocks.challengeHolder.mock.calls.map(([, { name }]) => name).sort()).toEqual([
            "blog.example",
            "shop.example",
            "taken.example",
        ]);
    });

    it("adds zones a few at a time, counting only the ones whose records Fastploy wrote", async () => {
        mocks.domainNames.mockResolvedValue([{ name: "other.example" }]);
        const managed = { cloudflareZoneId: "z", status: "VERIFIED", statusMessage: null };
        mocks.addDomain.mockImplementation(async (_org: string, name: string) => {
            if (name === "blog.example") throw new ServiceException("blog.example is already in this Organization.");
            if (name === "slow.example")
                return { cloudflareZoneId: "z", status: "PENDING", statusMessage: "Cloudflare refused it." };
            return managed;
        });
        const { body } = await call("POST", "/domains/cloudflare-zones", {
            names: ["shop.example", "blog.example", "shop.example", "other.example", "slow.example"],
        });
        expect(body).toEqual({
            added: 1,
            failed: [
                { name: "blog.example", message: "blog.example is already in this Organization." },
                { name: "other.example", message: "Used by another organization." },
                { name: "slow.example", message: "Cloudflare refused it." },
            ],
        });
        // Another Organization's zone is never added here.
        expect(mocks.addDomain.mock.calls.map(([, name]) => name).sort()).toEqual([
            "blog.example",
            "shop.example",
            "slow.example",
        ]);
        expect(mocks.domainNames).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ organizationId: { not: "org-1" } }) }),
        );
        expect(
            (await call("POST", "/domains/cloudflare-zones", { names: new Array(101).fill("a.example") })).status,
        ).toBe(422);
        mocks.addDomain.mockRejectedValueOnce(new Error("database down"));
        expect((await call("POST", "/domains/cloudflare-zones", { names: ["x.example"] })).status).toBe(500);
    });
});

describe("team login on /api/app", () => {
    it("answers the hand-off back to the hostname, or why the person may not open it", async () => {
        mocks.signIn.mockResolvedValue("https://web.example.com/?fastploy_route_token=t");
        const body = { appId: "app-1", return: "https://web.example.com/" };
        expect((await call("POST", "/route-auth/sign-in", body)).body).toEqual({
            redirect: "https://web.example.com/?fastploy_route_token=t",
        });
        expect(mocks.signIn).toHaveBeenCalledWith(TEST_SESSION, "app-1", "https://web.example.com/");

        mocks.signIn.mockRejectedValue(new ForbiddenException("Only people who can see Web in Fastploy can open it."));
        const refused = await call("POST", "/route-auth/sign-in", body);
        expect(refused).toMatchObject({
            status: 403,
            body: { detail: "Only people who can see Web in Fastploy can open it." },
        });
    });
});
