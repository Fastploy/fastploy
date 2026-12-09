const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    list: vi.fn(),
    dnsRecords: vi.fn(),
    computes: vi.fn(async () => [] as unknown[]),
    appDomains: vi.fn(async () => [] as unknown[]),
    sslReading: vi.fn(async (_domain: unknown) => ({ mode: undefined as string | undefined, refused: false })),
    verify: vi.fn(),
    setCompute: vi.fn(),
    syncAppDomain: vi.fn(),
    signIn: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { compute: { findMany: mocks.computes }, appDomain: { findMany: mocks.appDomains } } },
}));
vi.mock("@/server/domains/generated-domain.service", () => ({
    default: { platformDomain: () => "fastploy.app", computeTarget: (id: string) => `${id}.fastploy.app` },
}));
vi.mock("@/server/connections/cloudflare-connection.service", () => ({
    default: { isConnected: async () => true, isAvailable: () => true },
}));
vi.mock("@/server/domains/cloudflare-domain.service", () => ({ default: { sslReading: mocks.sslReading } }));
vi.mock("@/server/domains/domain.service", () => ({
    default: { list: mocks.list, dnsRecords: mocks.dnsRecords, verify: mocks.verify, setCompute: mocks.setCompute },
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
            expect.objectContaining({ where: { domainId: null, app: { project: { organizationId: "org-1" } } } }),
        );
    });

    it("marks the domains whose Cloudflare connection is refused, stored or found by their SSL read", async () => {
        const managed = (name: string, lastError: string | null) =>
            domain(name, { cloudflareZoneId: `zone-${name}`, cloudflareConnection: { lastError } });
        mocks.list.mockResolvedValue([
            managed("revoked.example", "Cloudflare revoked this connection."),
            managed("refused.example", null),
            managed("fine.example", null),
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
        expect(names((await call("GET", "/domains/checked")).body)).toEqual([
            "revoked.example: 0 records: refused",
            "refused.example: 0 records: refused",
            "fine.example: 0 records",
        ]);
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

        mocks.setCompute.mockResolvedValue({ name: "example.com", computeId: "compute-2", cloudflareZoneId: null });
        const moved = await call("POST", "/domains/d-1/compute", { computeId: "compute-2" });
        expect(moved.body).toEqual({
            message:
                "Domains now point to the new Compute. Change *.example.com to compute-2.fastploy.app at your DNS provider",
        });
        expect(mocks.setCompute).toHaveBeenCalledWith("org-1", "d-1", "compute-2");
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
