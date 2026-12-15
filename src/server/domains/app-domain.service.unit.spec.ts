const mocks = vi.hoisted(() => ({
    findMembership: vi.fn(),
    findAppDomain: vi.fn(),
    findFirstAppDomain: vi.fn(),
    createAppDomain: vi.fn(),
    updateAppDomain: vi.fn(),
    findApp: vi.fn(),
    createPort: vi.fn(),
    addresses: vi.fn(),
    findApps: vi.fn(async () => [] as { publicDomain: string }[]),
    findUniqueApp: vi.fn(async () => null as { id: string } | null),
    publishCompute: vi.fn(),
    updateManyAppDomains: vi.fn(),
    certificateStatus: vi.fn(
        async (): Promise<{ ready: boolean; expiresAt: Date | null; failedAt: Date | null; error: string | null }> => ({
            ready: false,
            expiresAt: null,
            failedAt: null,
            error: null,
        }),
    ),
    readyReplicas: vi.fn(async () => 1),
    openRollouts: vi.fn(async () => 0),
    findCovering: vi.fn(),
    ingressAddresses: vi.fn(),
    countAppDomains: vi.fn(),
    deleteAppDomainRow: vi.fn(),
    findAppDomains: vi.fn(),
    findAppOrThrow: vi.fn(),
    signalCompute: vi.fn(),
    syncCloudflareDomain: vi.fn(async () => undefined),
    dlog: vi.fn(),
    cnames: vi.fn(async (): Promise<string[]> => []),
    authoritativeCnames: vi.fn(async (): Promise<string[] | undefined> => undefined),
    sslMode: vi.fn(async (_domain: unknown): Promise<string | undefined> => undefined),
    claimOnSave: vi.fn(async () => ""),
    claimVerified: vi.fn(async () => null as { domain: { name: string } } | null),
    holderElsewhere: vi.fn(async () => null as { domain: { name: string } } | null),
}));
// Who reserved a hostname is the database's to say: the integration spec covers it.
vi.mock("./hostname-claim.utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./hostname-claim.utils")>()),
    claimOnSave: mocks.claimOnSave,
    claimVerified: mocks.claimVerified,
    holderElsewhere: mocks.holderElsewhere,
}));
vi.mock("../adapters/db.client", () => {
    const client = {
        app: {
            findFirst: mocks.findApp,
            findUniqueOrThrow: mocks.findAppOrThrow,
            findMany: mocks.findApps,
            findUnique: mocks.findUniqueApp,
        },
        appPort: { create: mocks.createPort },
        replica: { count: mocks.readyReplicas },
        rollout: { count: mocks.openRollouts },
        stackMember: { findFirst: mocks.findMembership },
        appDomain: {
            count: mocks.countAppDomains,
            delete: mocks.deleteAppDomainRow,
            findMany: mocks.findAppDomains,
            findUniqueOrThrow: mocks.findAppDomain,
            findFirst: mocks.findFirstAppDomain,
            create: mocks.createAppDomain,
            update: mocks.updateAppDomain,
            updateMany: mocks.updateManyAppDomains,
        },
        $transaction: (write: (tx: unknown) => unknown) => write(client),
    };
    return { default: { client } };
});
vi.mock("../adapters/domain-dns.adapter", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../adapters/domain-dns.adapter")>()),
    default: {
        addresses: mocks.addresses,
        cnames: mocks.cnames,
        authoritativeCnames: mocks.authoritativeCnames,
    },
}));
vi.mock("../compute/security-policy.service", () => ({ signalCompute: mocks.signalCompute }));
vi.mock("./certificate.service", () => ({ default: { statusFor: mocks.certificateStatus } }));
vi.mock("../compute/entrance.utils", () => ({ entranceAddresses: mocks.ingressAddresses }));
vi.mock("../deployments/deployment-logs.service", () => ({ dlog: mocks.dlog }));
vi.mock("./domain.service", () => ({
    default: {
        findCovering: mocks.findCovering,
        delegationTarget: async () => "a1b2c3.acme.fastploy.app",
    },
}));
vi.mock("./generated-domain.service", () => ({
    default: {
        publishCompute: mocks.publishCompute,
        computeDomain: async () => "acme.fastploy.app",
        isGenerated: (hostname: string) => hostname.endsWith(".fastploy.app"),
        suggestLabel: (...names: string[]) =>
            names
                .join("-")
                .toLowerCase()
                .replace(/[^a-z0-9-]+/g, "-"),
        assertAllowed: vi.fn(),
        computeTarget: (computeId: string) => `compute-${computeId}.fastploy.app`,
    },
}));
vi.mock("./cloudflare-domain.service", () => ({
    default: {
        sync: mocks.syncCloudflareDomain,
        sslReading: async (domain: unknown) => ({ mode: await mocks.sslMode(domain), refused: false }),
    },
}));

import { DEFAULT_TRAFFIC_SETTINGS } from "@/shared/model/traffic-protection.model";
import { DomainDnsUnavailableError } from "../adapters/domain-dns.adapter";
import appDomainService from "./app-domain.service";

const COMPUTE_IP = "144.91.94.213";

function stored(overrides: Record<string, unknown> = {}) {
    return {
        id: "app-domain-1",
        hostname: "shop.example.com",
        pathPrefix: "/",
        port: 3000,
        domainId: "domain-1",
        status: "PENDING_VERIFICATION",
        cloudflareProxied: false,
        domain: { id: "domain-1", name: "example.com", status: "VERIFIED" },
        app: {
            ...DEFAULT_TRAFFIC_SETTINGS,
            id: "app-1",
            projectId: "project-1",
            environmentId: "environment-1",
            appType: "APP",
            appPorts: [{ port: 3000 }],
            protection: "NONE",
            environment: { compute: { id: "compute-1" } },
        },
        ...overrides,
    };
}

/** The certificate that covers the App domain is issued from now on. */
function certificateReady() {
    mocks.certificateStatus.mockResolvedValue({ ready: true, expiresAt: null, failedAt: null, error: null });
}

async function syncStatus(appDomain = stored()) {
    mocks.findAppDomain.mockResolvedValue(appDomain);
    await appDomainService.sync(appDomain.id);
    return mocks.updateAppDomain.mock.calls.at(-1)?.[0].data;
}

describe("App domain status", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.certificateStatus.mockResolvedValue({ ready: false, expiresAt: null, failedAt: null, error: null });
        mocks.readyReplicas.mockResolvedValue(1);
        mocks.updateAppDomain.mockImplementation(async ({ data }) => data);
        mocks.addresses.mockResolvedValue({ ipv4: [], ipv6: [] });
        mocks.ingressAddresses.mockResolvedValue([COMPUTE_IP]);
    });

    it("waits for domain verification before touching the Compute, asking for every missing record at once", async () => {
        const pending = { id: "domain-1", name: "example.com", status: "PENDING" };
        const data = await syncStatus(stored({ domain: pending }));
        expect(data).toMatchObject({
            status: "PENDING_VERIFICATION",
            statusMessage:
                "Waiting for DNS records. Add these records at your DNS provider: CNAME _acme-challenge.example.com → a1b2c3.acme.fastploy.app; CNAME shop.example.com → compute-compute-1.fastploy.app.",
        });
        expect(mocks.signalCompute).not.toHaveBeenCalled();

        // While the domain serves every subdomain from the App's Compute, the wildcard is its record.
        const everySubdomain = { ...pending, computeId: "compute-1" };
        expect(await syncStatus(stored({ domain: everySubdomain }))).toMatchObject({
            statusMessage: expect.stringContaining("; CNAME *.example.com → compute-compute-1.fastploy.app."),
        });
        // From another Compute, it is not.
        expect(await syncStatus(stored({ domain: { ...everySubdomain, computeId: "compute-2" } }))).toMatchObject({
            statusMessage: expect.stringContaining("; CNAME shop.example.com → compute-compute-1.fastploy.app."),
        });

        // A deeper hostname needs its own certificate record too.
        expect(await syncStatus(stored({ hostname: "eu.shop.example.com", domain: pending }))).toMatchObject({
            statusMessage: expect.stringContaining(
                "CNAME _acme-challenge.example.com → a1b2c3.acme.fastploy.app; CNAME _acme-challenge.eu.shop.example.com → a1b2c3.acme.fastploy.app; CNAME eu.shop.example.com → compute-compute-1.fastploy.app.",
            ),
        });

        // Traffic that already arrives, or a record on its way, is not asked for again.
        mocks.addresses.mockResolvedValueOnce({ ipv4: [COMPUTE_IP], ipv6: [] });
        expect(await syncStatus(stored({ domain: pending }))).toMatchObject({
            statusMessage:
                "Waiting for DNS records. Add this record at your DNS provider: CNAME _acme-challenge.example.com → a1b2c3.acme.fastploy.app.",
        });
        mocks.authoritativeCnames.mockResolvedValueOnce(["compute-compute-1.fastploy.app"]);
        expect(await syncStatus(stored({ domain: pending }))).toMatchObject({
            statusMessage: expect.stringMatching(
                /^Waiting for DNS records. Add this record at your DNS provider: CNAME _acme-challenge/,
            ),
        });
    });

    it("says who uses a hostname another Organization verified, and routes nothing to it here", async () => {
        const held =
            "Another Organization uses shop.example.com through example.com, which it verified. If example.com is yours now, verify it on the Domains page.";
        mocks.holderElsewhere.mockResolvedValueOnce({ domain: { name: "example.com" } });
        const domain = { id: "domain-1", name: "example.com", organizationId: "org-1", status: "PENDING" };
        expect(await syncStatus(stored({ domain, unverifiedIn: "org-1" }))).toMatchObject({
            status: "PENDING_VERIFICATION",
            statusMessage: held,
        });
        mocks.claimVerified.mockResolvedValueOnce({ domain: { name: "example.com" } });
        const verified = { ...domain, status: "VERIFIED" };
        expect(await syncStatus(stored({ domain: verified, unverifiedIn: "org-1" }))).toMatchObject({
            status: "ERROR",
            statusMessage: held,
        });
        expect(mocks.signalCompute).not.toHaveBeenCalled();
    });

    it("reports a port that was removed from the App", async () => {
        const data = await syncStatus(stored({ port: 8080 }));
        expect(data).toMatchObject({ status: "ERROR", statusMessage: expect.stringContaining("8080") });
    });

    it("gets the certificate before DNS points anywhere, then asks for the traffic record", async () => {
        expect(await syncStatus()).toMatchObject({ status: "ISSUING_CERTIFICATE" });
        // The Servers take the App domain's route from its row now, and the certificate that covers it is read.
        expect(mocks.signalCompute).toHaveBeenCalledWith("compute-1");
        expect(mocks.certificateStatus).toHaveBeenCalledWith("compute-1", "shop.example.com");
        certificateReady();
        expect(await syncStatus()).toMatchObject({
            status: "PENDING_DNS",
            statusMessage:
                "Waiting for DNS records. Add CNAME shop.example.com → compute-compute-1.fastploy.app at your DNS provider.",
        });
    });

    it("names what DNS shows instead of the Compute target, and waits for a record public DNS does not show yet", async () => {
        certificateReady();
        mocks.addresses.mockResolvedValue({ ipv4: ["203.0.113.9"], ipv6: [] });
        mocks.cnames.mockResolvedValueOnce(["shop.herokudns.com"]);
        expect(await syncStatus()).toMatchObject({
            status: "PENDING_DNS",
            statusMessage:
                "DNS shows CNAME shop.herokudns.com for shop.example.com, not your Servers. Change it to CNAME shop.example.com → compute-compute-1.fastploy.app at your DNS provider.",
        });
        expect(await syncStatus()).toMatchObject({
            statusMessage: expect.stringMatching(
                /^DNS shows A 203\.0\.113\.9 for shop\.example\.com, not your Servers\./,
            ),
        });

        mocks.addresses.mockResolvedValue({ ipv4: [], ipv6: [] });
        mocks.authoritativeCnames.mockResolvedValueOnce(["compute-compute-1.fastploy.app"]);
        expect(await syncStatus()).toMatchObject({
            status: "PENDING_DNS",
            statusMessage: "Record added. Waiting for public DNS.",
        });
        expect(mocks.authoritativeCnames).toHaveBeenCalledWith("shop.example.com");
    });

    it("flags a hostname Cloudflare proxies to a zone whose SSL mode loops, when the connection can read it", async () => {
        certificateReady();
        mocks.addresses.mockResolvedValue({ ipv4: ["104.16.5.7"], ipv6: [] });
        const managed = {
            id: "domain-1",
            name: "example.com",
            status: "VERIFIED",
            cloudflareZoneId: "zone-1",
            cloudflareZoneName: "example.com",
        };
        const proxied = stored({ domain: managed, cloudflareProxied: true });
        mocks.sslMode.mockResolvedValueOnce("flexible");
        expect(await syncStatus(proxied)).toMatchObject({
            status: "ERROR",
            statusMessage: "Cloudflare SSL is set to Flexible. Set it to Full (strict) so HTTPS works.",
        });
        mocks.sslMode.mockResolvedValueOnce("off");
        expect(await syncStatus(proxied)).toMatchObject({
            statusMessage: expect.stringContaining("Cloudflare SSL is set to Off."),
        });
        expect(mocks.sslMode).toHaveBeenCalledWith(managed);

        // Full, a setting the connection may not read, a direct hostname and one too deep to proxy all pass.
        mocks.sslMode.mockResolvedValueOnce("full");
        expect(await syncStatus(proxied)).toMatchObject({ status: "ACTIVE" });
        expect(await syncStatus(proxied)).toMatchObject({ status: "ACTIVE" });
        mocks.sslMode.mockClear();
        expect(await syncStatus(stored({ domain: managed, cloudflareProxied: false }))).toMatchObject({
            status: "ACTIVE",
        });
        expect(
            await syncStatus(stored({ hostname: "eu.shop.example.com", domain: managed, cloudflareProxied: true })),
        ).toMatchObject({ status: "ACTIVE" });
        expect(mocks.sslMode).not.toHaveBeenCalled();
    });

    it("asks for a CNAME to the Compute target at the apex and for deeper hostnames, and nothing in Cloudflare", async () => {
        certificateReady();
        expect(await syncStatus(stored({ hostname: "example.com" }))).toMatchObject({
            statusMessage: expect.stringContaining(
                "(at the root, as CNAME flattening or an ALIAS record) at your DNS provider",
            ),
        });
        expect(await syncStatus(stored({ hostname: "eu.shop.example.com" }))).toMatchObject({
            statusMessage:
                "Waiting for DNS records. Add CNAME eu.shop.example.com → compute-compute-1.fastploy.app at your DNS provider.",
        });
        const managed = {
            id: "domain-1",
            name: "example.com",
            status: "VERIFIED",
            cloudflareZoneId: "zone-1",
            cloudflareZoneName: "example.com",
        };
        expect(await syncStatus(stored({ domain: managed }))).toMatchObject({
            statusMessage: "Adding this domain's records in Cloudflare.",
        });
    });

    it("accepts a hostname that a Cloudflare zone proxies", async () => {
        certificateReady();
        mocks.addresses.mockResolvedValue({ ipv4: ["104.16.5.7"], ipv6: [] });
        expect(await syncStatus()).toMatchObject({ status: "ACTIVE" });
    });

    const builtIn = () => stored({ hostname: "shop.acme.fastploy.app", domainId: null, domain: null });

    it("serves generated domains with the Compute's wildcard certificate, waiting while it is issued", async () => {
        expect(await syncStatus(builtIn())).toMatchObject({ status: "ISSUING_CERTIFICATE" });
        expect(mocks.certificateStatus).toHaveBeenCalledWith("compute-1", "shop.acme.fastploy.app");
    });

    it("goes live on the Compute's wildcard without publishing anything for the hostname", async () => {
        certificateReady();
        mocks.addresses.mockResolvedValue({ ipv4: [COMPUTE_IP], ipv6: [] });
        expect(await syncStatus(builtIn())).toMatchObject({ status: "ACTIVE" });
        expect(mocks.publishCompute).not.toHaveBeenCalled();
    });

    it("publishes the Compute's wildcard again when it lacks a Server that serves", async () => {
        certificateReady();
        mocks.ingressAddresses.mockResolvedValue([COMPUTE_IP, "144.91.94.214"]);
        mocks.addresses.mockResolvedValue({ ipv4: [COMPUTE_IP], ipv6: [] });
        expect(await syncStatus(builtIn())).toMatchObject({ status: "ACTIVE" });
        expect(mocks.publishCompute).toHaveBeenCalledWith("compute-1");

        mocks.publishCompute.mockClear();
        mocks.addresses.mockResolvedValue({ ipv4: [COMPUTE_IP, "144.91.94.214"], ipv6: [] });
        expect(await syncStatus(builtIn())).toMatchObject({ status: "ACTIVE" });
        expect(mocks.publishCompute).not.toHaveBeenCalled();
    });

    it("publishes the Compute's wildcard again when a generated domain does not resolve", async () => {
        certificateReady();
        expect(await syncStatus(builtIn())).toMatchObject({
            status: "PENDING_DNS",
            statusMessage: "Publishing this domain.",
        });
        expect(mocks.publishCompute).toHaveBeenCalledWith("compute-1");
    });

    it("goes live once the certificate is ready, DNS points here and the App is deployed", async () => {
        certificateReady();
        mocks.addresses.mockResolvedValue({ ipv4: [COMPUTE_IP], ipv6: [] });
        // The proxy has nowhere to send traffic until a Replica of the App is ready.
        mocks.readyReplicas.mockResolvedValueOnce(0);
        expect(await syncStatus()).toMatchObject({
            status: "WAITING_FOR_DEPLOYMENT",
            statusMessage: "HTTPS is ready. The App serves traffic once one of its Replicas runs.",
        });
        expect(mocks.readyReplicas).toHaveBeenCalledWith({
            where: { appId: "app-1", role: "APP", desiredState: "RUN", ready: true },
        });
        expect(await syncStatus()).toMatchObject({ status: "ACTIVE", statusMessage: null });
    });

    it("says a stopped App's domain waits for the App to start, not for a deploy", async () => {
        certificateReady();
        mocks.addresses.mockResolvedValue({ ipv4: [COMPUTE_IP], ipv6: [] });
        const app = { ...stored().app, desiredState: "STOPPED" };
        expect(await syncStatus(stored({ app }))).toMatchObject({
            status: "APP_STOPPED",
            statusMessage: "HTTPS is ready, but the App is stopped. Start the App to serve this domain.",
        });
        expect(mocks.readyReplicas).not.toHaveBeenCalled();
    });

    it("says a starting App's domain is Starting until its Start is accepted, never asking for a deploy", async () => {
        certificateReady();
        mocks.addresses.mockResolvedValue({ ipv4: [COMPUTE_IP], ipv6: [] });
        // Its first Replica is ready, but the Start is not accepted yet.
        mocks.readyReplicas.mockResolvedValue(1);
        mocks.openRollouts.mockResolvedValue(1);
        onTestFinished(() => {
            mocks.readyReplicas.mockResolvedValue(1);
            mocks.openRollouts.mockResolvedValue(0);
        });
        // The minute's reconcile can reach it before Start wrote Starting, and after.
        for (const status of ["APP_STOPPED", "STARTING"] as const) {
            expect(await syncStatus(stored({ status }))).toMatchObject({
                status: "STARTING",
                statusMessage:
                    "HTTPS is ready. The App is starting; this domain goes live once its Replicas are ready.",
            });
        }
        expect(mocks.openRollouts).toHaveBeenCalledWith({ where: { appId: "app-1", endedAt: null, acceptedAt: null } });
        // A rollout of an App that was never stopped is a deploy, not a Start.
        mocks.readyReplicas.mockResolvedValue(0);
        expect(await syncStatus(stored({ status: "WAITING_FOR_DEPLOYMENT" }))).toMatchObject({
            status: "WAITING_FOR_DEPLOYMENT",
        });
        const starting = stored({ status: "STARTING" });
        // Once its Start ended without a ready Replica, it waits for a deploy as any App does.
        mocks.openRollouts.mockResolvedValue(0);
        mocks.readyReplicas.mockResolvedValue(0);
        expect(await syncStatus(starting)).toMatchObject({ status: "WAITING_FOR_DEPLOYMENT" });
        mocks.readyReplicas.mockResolvedValue(1);
        expect(await syncStatus(starting)).toMatchObject({ status: "ACTIVE" });
    });

    it("records the certificate's expiry and last failure for Alerts, and says a failing one keeps retrying", async () => {
        const expiresAt = new Date("2026-10-01T00:00:00Z");
        const failedAt = new Date("2026-09-20T08:00:00Z");
        const error = "CAA record for example.com prevents issuance";
        mocks.certificateStatus.mockResolvedValueOnce({ ready: false, expiresAt: null, failedAt, error });
        expect(await syncStatus()).toMatchObject({
            status: "ISSUING_CERTIFICATE",
            statusMessage: "Couldn't get an HTTPS certificate yet. Retrying.",
            certificateExpiresAt: null,
            certificateFailedAt: failedAt,
            certificateError: error,
        });
        mocks.certificateStatus.mockResolvedValueOnce({ ready: true, expiresAt, failedAt: null, error: null });
        expect(await syncStatus()).toMatchObject({
            status: "PENDING_DNS",
            certificateExpiresAt: expiresAt,
            certificateFailedAt: null,
            certificateError: null,
        });
    });

    it("keeps the recorded certificate when the sync stops before it or fails, so its Alert stays open", async () => {
        const certificateFields = ["certificateExpiresAt", "certificateFailedAt", "certificateError"];
        const unverified = stored({ domain: { id: "domain-1", name: "example.com", status: "PENDING" } });
        const portGone = stored({ port: 4000 });
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.signalCompute.mockRejectedValueOnce(new Error("The database is unreachable."));
        for (const [appDomain, status] of [
            [unverified, "PENDING_VERIFICATION"],
            [portGone, "ERROR"],
            [stored(), "ERROR"],
        ] as const) {
            const data = await syncStatus(appDomain);
            expect(data).toMatchObject({ status });
            for (const field of certificateFields) expect(data).not.toHaveProperty(field);
        }
    });

    it("keeps the last status when public DNS cannot be reached", async () => {
        certificateReady();
        mocks.addresses.mockRejectedValue(new DomainDnsUnavailableError());
        mocks.findAppDomain.mockResolvedValue(stored());
        await expect(appDomainService.sync("app-domain-1")).rejects.toBeInstanceOf(DomainDnsUnavailableError);
        expect(mocks.updateAppDomain).not.toHaveBeenCalled();
    });
});

describe("App domain validation", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findApp.mockResolvedValue({
            id: "app-1",
            projectId: "project-1",
            environmentId: "environment-1",
            environment: { computeId: "compute-1" },
            appPorts: [{ port: 3000 }],
        });
        mocks.findCovering.mockResolvedValue({ id: "domain-1", computeId: "compute-1" });
        mocks.findFirstAppDomain.mockResolvedValue(null);
        mocks.createAppDomain.mockImplementation(async ({ data }) => data);
    });

    const input = { appId: "app-1", hostname: "Shop.Example.com", pathPrefix: "api/", port: 3000 };

    it("normalizes the hostname and path and links the covering domain", async () => {
        await expect(appDomainService.save("org-1", input)).resolves.toMatchObject({
            hostname: "shop.example.com",
            pathPrefix: "/api",
            domainId: "domain-1",
        });
        // A zone Fastploy manages gets the records an apex or deeper hostname needs.
        expect(mocks.syncCloudflareDomain).toHaveBeenCalledWith("domain-1");
    });

    it("refuses hostnames fastploy.yaml's domains set, unless the file's apply writes them", async () => {
        mocks.findMembership.mockResolvedValueOnce({
            managedFields: JSON.stringify(["domains"]),
            overriddenFields: "[]",
            stack: { name: "shop" },
        });
        await expect(appDomainService.save("org-1", input)).rejects.toThrow(
            "Domains are managed by fastploy.yaml in Stack shop. Change domains in the file instead.",
        );
        expect(mocks.createAppDomain).not.toHaveBeenCalled();
        await expect(appDomainService.save("org-1", input, { source: "stack" })).resolves.toMatchObject({
            hostname: "shop.example.com",
        });
    });

    it("adds a port the App does not list yet, and keeps ports it already has", async () => {
        await appDomainService.save("org-1", input);
        expect(mocks.createPort).not.toHaveBeenCalled();
        await expect(appDomainService.save("org-1", { ...input, port: 9000 })).resolves.toMatchObject({ port: 9000 });
        expect(mocks.createPort).toHaveBeenCalledWith({ data: { appId: "app-1", port: 9000 } });
    });

    it("rejects ports outside 1 to 65535 and hostnames without a domain", async () => {
        for (const port of [0, 65_536, 80.5]) {
            await expect(appDomainService.save("org-1", { ...input, port })).rejects.toThrow(
                "Enter a port from 1 to 65535.",
            );
        }
        expect(mocks.createPort).not.toHaveBeenCalled();
        mocks.findCovering.mockResolvedValue(undefined);
        await expect(appDomainService.save("org-1", input)).rejects.toThrow(
            "Add example.com on the Domains page first.",
        );
    });

    it("sends a new hostname of a Cloudflare-connected domain through Cloudflare when its free certificate covers it", async () => {
        const connected = {
            id: "domain-1",
            name: "example.com",
            cloudflareZoneId: "zone-1",
            cloudflareZoneName: "example.com",
            computeId: "compute-1",
        };
        mocks.findCovering.mockResolvedValue(connected);
        await expect(appDomainService.save("org-1", input)).resolves.toMatchObject({ cloudflareProxied: true });
        await expect(
            appDomainService.save("org-1", { ...input, hostname: "eu.shop.example.com" }),
        ).resolves.toMatchObject({
            cloudflareProxied: false,
        });
        // Another path of a hostname follows the hostname's choice.
        mocks.findFirstAppDomain.mockResolvedValue({
            cloudflareProxied: false,
            app: { environmentId: "environment-1" },
        });
        await expect(appDomainService.save("org-1", input)).resolves.toMatchObject({ cloudflareProxied: false });
        mocks.findCovering.mockResolvedValue({
            id: "domain-1",
            name: "example.com",
            cloudflareZoneId: null,
            computeId: "compute-1",
        });
        await expect(appDomainService.save("org-1", input)).resolves.toMatchObject({ cloudflareProxied: false });
    });

    it("counts Cloudflare's free certificate from the zone's name, not from the domain added in it", async () => {
        const inParent = {
            id: "domain-1",
            name: "app.example.com",
            cloudflareZoneId: "zone-1",
            cloudflareZoneName: "example.com",
            computeId: "compute-1",
        };
        mocks.findCovering.mockResolvedValue(inParent);
        const deep = { ...input, hostname: "web.app.example.com" };
        await expect(appDomainService.save("org-1", deep)).resolves.toMatchObject({ cloudflareProxied: false });
        mocks.findCovering.mockResolvedValue({ ...inParent, cloudflareZoneName: "app.example.com" });
        await expect(appDomainService.save("org-1", deep)).resolves.toMatchObject({ cloudflareProxied: true });
        // A zone whose name Fastploy has not read yet sends nothing through Cloudflare.
        mocks.findCovering.mockResolvedValue({ ...inParent, cloudflareZoneName: null });
        await expect(appDomainService.save("org-1", { ...input, hostname: "app.example.com" })).resolves.toMatchObject({
            cloudflareProxied: false,
        });
    });

    it("takes a hostname on any Compute, whatever Compute its domain serves every subdomain from", async () => {
        for (const computeId of [null, "compute-2"]) {
            mocks.findCovering.mockResolvedValue({ id: "domain-1", name: "example.com", computeId });
            mocks.createAppDomain.mockClear();
            await appDomainService.save("org-1", input);
            expect(mocks.createAppDomain).toHaveBeenCalledWith(
                expect.objectContaining({ data: expect.objectContaining({ domainId: "domain-1" }) }),
            );
        }
        // Its own record is written where Fastploy manages the zone.
        expect(mocks.syncCloudflareDomain).toHaveBeenCalledWith("domain-1");
    });
});

describe("App domain deployment and removal", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.countAppDomains.mockResolvedValue(0);
        mocks.findAppDomains.mockResolvedValue([{ id: "app-domain-1" }, { id: "app-domain-2" }]);
    });
    afterEach(() => vi.restoreAllMocks());

    it.each([
        ["ACTIVE", false],
        ["ERROR", true],
        ["PENDING_DNS", true],
        ["PENDING_VERIFICATION", true],
    ])("applies every App domain and logs %s ones that need attention", async (status, logged) => {
        vi.spyOn(appDomainService, "sync").mockResolvedValue({
            hostname: "shop.example.com",
            status,
            statusMessage: "Needs attention",
        } as never);

        await appDomainService.applyForApp("deployment-1", { id: "app-1" });

        expect(mocks.findAppDomains).toHaveBeenCalledWith({ where: { appId: "app-1" }, select: { id: true } });
        expect(appDomainService.sync).toHaveBeenCalledWith("app-domain-2", "deployment-1");
        expect(mocks.dlog).toHaveBeenCalledTimes(logged ? 2 : 0);
    });

    it("applies the App domains the App has now, not those of an older Deployment's snapshot", async () => {
        vi.spyOn(appDomainService, "sync").mockResolvedValue({ status: "ACTIVE" } as never);
        // The snapshot still lists appDomain-1, which a fastploy.yaml apply replaced with appDomain-3 since.
        mocks.findAppDomains.mockResolvedValue([{ id: "app-domain-3" }]);

        await appDomainService.applyForApp("deployment-1", { id: "app-1" });

        expect(appDomainService.sync).toHaveBeenCalledExactlyOnceWith("app-domain-3", "deployment-1");
    });

    it("says at once that a stopped App's serving domains wait for it to start, as their next check would", async () => {
        mocks.updateManyAppDomains.mockResolvedValue({ count: 1 });

        await appDomainService.appStopped({ id: "app-1", projectId: "project-1" });

        expect(mocks.updateManyAppDomains).toHaveBeenCalledWith({
            where: { appId: "app-1", status: { in: ["ACTIVE", "WAITING_FOR_DEPLOYMENT", "STARTING"] } },
            data: {
                status: "APP_STOPPED",
                statusMessage: "HTTPS is ready, but the App is stopped. Start the App to serve this domain.",
            },
        });
    });

    it("says at once that a started App's stopped domains are starting", async () => {
        mocks.updateManyAppDomains.mockResolvedValue({ count: 1 });

        await appDomainService.appStarting({ id: "app-1", projectId: "project-1" });

        expect(mocks.updateManyAppDomains).toHaveBeenCalledWith({
            where: { appId: "app-1", status: "APP_STOPPED" },
            data: {
                status: "STARTING",
                statusMessage:
                    "HTTPS is ready. The App is starting; this domain goes live once its Replicas are ready.",
            },
        });
    });

    it("removes an App domain, wakes the Compute's Servers and drops the hostname's records once nothing uses it", async () => {
        mocks.findAppDomain.mockResolvedValue({
            id: "app-domain-1",
            hostname: "shop.example.com",
            domainId: "domain-1",
            app: { id: "app-1", projectId: "project-1", environment: { computeId: "compute-1" } },
        });

        await appDomainService.remove("app-domain-1");

        expect(mocks.deleteAppDomainRow).toHaveBeenCalledWith({ where: { id: "app-domain-1" } });
        expect(mocks.signalCompute).toHaveBeenCalledWith("compute-1");
        expect(mocks.syncCloudflareDomain).toHaveBeenCalledWith("domain-1");

        mocks.syncCloudflareDomain.mockClear();
        mocks.countAppDomains.mockResolvedValueOnce(1);
        await appDomainService.remove("app-domain-1");
        expect(mocks.syncCloudflareDomain).not.toHaveBeenCalled();
    });
});

describe("generated domains for new Apps", () => {
    beforeEach(() => vi.clearAllMocks());

    it("suggests the next free label below the Compute's domain instead of one that is already routed", async () => {
        mocks.findAppDomains.mockResolvedValue([
            { hostname: "web.acme.fastploy.app" },
            { hostname: "web-2.acme.fastploy.app" },
        ]);
        // A public database's address is taken too.
        mocks.findApps.mockResolvedValueOnce([{ publicDomain: "web-3.acme.fastploy.app" }]);
        await expect(appDomainService.availableGeneratedLabel("compute-1", "web")).resolves.toBe("web-4");
        expect(mocks.findAppDomains).toHaveBeenCalledWith({
            where: { hostname: { startsWith: "web", endsWith: ".acme.fastploy.app" } },
            select: { hostname: true },
        });
        expect(mocks.findApps).toHaveBeenCalledWith({
            where: { publicDomain: { startsWith: "web", endsWith: ".acme.fastploy.app" } },
            select: { publicDomain: true },
        });
        mocks.findAppDomains.mockResolvedValue([]);
        await expect(appDomainService.availableGeneratedLabel("compute-1", "web")).resolves.toBe("web");
    });

    it("skips databases, Apps without a TCP port, and Apps that already have a hostname", async () => {
        const app = (overrides: Record<string, unknown>) => ({
            name: "web",
            appType: "APP",
            appPorts: [{ port: 3000, protocol: "TCP" }],
            domains: [],
            environment: { computeId: "compute-1" },
            ...overrides,
        });
        const udpOnly = { appPorts: [{ port: 53, protocol: "UDP" }] };
        for (const skipped of [
            { appType: "REDIS" },
            { appPorts: [] },
            { domains: [{ domainId: "domain-1" }] },
            udpOnly,
        ]) {
            mocks.findApp.mockResolvedValueOnce(app(skipped));
            await expect(appDomainService.assignGeneratedDomain("org-1", "app-1")).resolves.toBeUndefined();
        }
        // HTTP needs TCP: a UDP-only App never takes the port meant for an App without any.
        mocks.findApp.mockResolvedValueOnce(app(udpOnly));
        await expect(appDomainService.assignGeneratedDomain("org-1", "app-1", "shop", 3000)).resolves.toBeUndefined();
        expect(mocks.createAppDomain).not.toHaveBeenCalled();
    });

    it("domains the first TCP port the App lists, never a UDP one", async () => {
        const app = (appPorts: { port: number; protocol: string }[]) => ({
            id: "app-1",
            projectId: "project-1",
            environmentId: "environment-1",
            name: "web",
            appType: "APP",
            appPorts,
            domains: [],
            environment: { computeId: "compute-1", type: "PRODUCTION", slug: "production" },
        });
        mocks.findAppDomains.mockResolvedValue([]);
        mocks.findFirstAppDomain.mockResolvedValue(null);
        mocks.createAppDomain.mockImplementation(async ({ data }) => data);
        for (const [appPorts, port] of [
            [
                [
                    { port: 53, protocol: "UDP" },
                    { port: 3000, protocol: "TCP" },
                ],
                3000,
            ],
            [
                [
                    { port: 9000, protocol: "TCP" },
                    { port: 3000, protocol: "TCP" },
                ],
                9000,
            ],
        ] as const) {
            mocks.findApp.mockResolvedValueOnce(app([...appPorts]));
            await expect(appDomainService.assignGeneratedDomain("org-1", "app-1")).resolves.toMatchObject({ port });
        }
        expect(mocks.findApp.mock.calls[0][0].select.appPorts).toEqual({
            select: { port: true, protocol: true },
            orderBy: [{ createdAt: "asc" }, { port: "asc" }],
        });
    });

    it("domains an App without ports to the port given for it", async () => {
        mocks.findApp.mockResolvedValue({
            id: "app-1",
            projectId: "project-1",
            environmentId: "environment-1",
            name: "worker",
            appType: "APP",
            appPorts: [],
            domains: [],
            environment: { computeId: "compute-1", type: "PRODUCTION", slug: "production" },
        });
        mocks.findAppDomains.mockResolvedValue([]);
        mocks.findFirstAppDomain.mockResolvedValue(null);
        mocks.createAppDomain.mockImplementation(async ({ data }) => data);
        await expect(appDomainService.assignGeneratedDomain("org-1", "app-1", "shop", 3000)).resolves.toMatchObject({
            hostname: "shop-worker.acme.fastploy.app",
            port: 3000,
        });
        expect(mocks.createPort).toHaveBeenCalledWith({ data: { appId: "app-1", port: 3000 } });
    });

    it("names an address outside Production after its Environment", async () => {
        mocks.findApp.mockResolvedValue({
            id: "app-1",
            projectId: "project-1",
            environmentId: "environment-2",
            name: "web",
            appType: "APP",
            appPorts: [{ port: 3000, protocol: "TCP" }],
            domains: [],
            environment: { computeId: "compute-1", type: "STAGING", slug: "staging" },
        });
        mocks.findAppDomains.mockResolvedValue([]);
        mocks.findFirstAppDomain.mockResolvedValue(null);
        mocks.createAppDomain.mockImplementation(async ({ data }) => data);
        await expect(appDomainService.assignGeneratedDomain("org-1", "app-1", "shop")).resolves.toMatchObject({
            hostname: "shop-web-staging.acme.fastploy.app",
        });
    });

    it("generates a domain on request only for a web App with a TCP port and no generated domain yet", async () => {
        const app = (overrides: Record<string, unknown>) => ({
            name: "web",
            appType: "APP",
            appPorts: [
                { port: 53, protocol: "UDP" },
                { port: 3000, protocol: "TCP" },
            ],
            domains: [{ domainId: "domain-1" }],
            environment: { computeId: "compute-1", type: "PRODUCTION", slug: "production" },
            ...overrides,
        });
        mocks.findApp.mockResolvedValueOnce(null);
        await expect(appDomainService.generateDomain("org-1", "app-1")).rejects.toThrow("App not found.");
        mocks.findApp.mockResolvedValueOnce(app({ appType: "POSTGRES" }));
        await expect(appDomainService.generateDomain("org-1", "app-1")).rejects.toThrow(
            "Only Apps get a generated domain.",
        );
        mocks.findApp.mockResolvedValueOnce(app({ domains: [{ domainId: null }] }));
        await expect(appDomainService.generateDomain("org-1", "app-1")).rejects.toThrow(
            "This App already has a generated domain.",
        );
        mocks.findApp.mockResolvedValueOnce(app({ appPorts: [{ port: 53, protocol: "UDP" }] }));
        await expect(appDomainService.generateDomain("org-1", "app-1")).rejects.toThrow(
            "Add a TCP port the App listens on first.",
        );
        expect(mocks.createAppDomain).not.toHaveBeenCalled();

        // A custom domain does not stand in for a generated one.
        mocks.findApp.mockResolvedValue({
            ...app({}),
            id: "app-1",
            projectId: "project-1",
            environmentId: "environment-1",
        });
        mocks.findAppDomains.mockResolvedValue([]);
        mocks.findFirstAppDomain.mockResolvedValue(null);
        mocks.createAppDomain.mockImplementation(async ({ data }) => data);
        await expect(appDomainService.generateDomain("org-1", "app-1")).resolves.toMatchObject({
            hostname: "web.acme.fastploy.app",
            port: 3000,
        });
        expect(mocks.findApp.mock.calls[0][0].where).toEqual({ id: "app-1", project: { organizationId: "org-1" } });
    });

    it("refuses a generated domain a public database answers at", async () => {
        mocks.findApp.mockResolvedValue({
            id: "app-1",
            environmentId: "environment-1",
            environment: { computeId: "compute-1" },
            appPorts: [{ port: 3000 }],
        });
        mocks.findUniqueApp.mockResolvedValueOnce({ id: "db-1" });
        await expect(
            appDomainService.save("org-1", {
                appId: "app-1",
                hostname: "db.acme.fastploy.app",
                pathPrefix: "/",
                port: 3000,
            }),
        ).rejects.toThrow("db.acme.fastploy.app is a database's public address. Choose another name.");
    });
});

describe("Cloudflare's proxy", () => {
    const appDomain = (
        hostname: string,
        cloudflareZoneId: string | null = "zone-1",
        cloudflareZoneName = "example.com",
    ) => ({
        id: "app-domain-1",
        hostname,
        domain: { id: "domain-1", name: "example.com", cloudflareZoneId, cloudflareZoneName },
        app: { id: "app-1", projectId: "project-1", environment: { computeId: "compute-1" } },
    });
    beforeEach(() => vi.clearAllMocks());

    it("switches every AppDomain of the hostname and rewrites the domain's records", async () => {
        mocks.findAppDomain.mockResolvedValue(appDomain("shop.example.com"));
        await appDomainService.setCloudflareProxied("appDomain-1", true);
        expect(mocks.updateManyAppDomains).toHaveBeenCalledWith({
            where: { hostname: "shop.example.com" },
            data: { cloudflareProxied: true },
        });
        expect(mocks.syncCloudflareDomain).toHaveBeenCalledWith("domain-1");
        // Traffic protection follows at once: the proxy finds the visitor behind Cloudflare only for proxied hostnames.
        expect(mocks.signalCompute).toHaveBeenCalledWith("compute-1");
    });

    it("refuses hostnames outside a Cloudflare zone, and proxying below what the free certificate covers", async () => {
        mocks.findAppDomain.mockResolvedValue(appDomain("shop.example.com", null));
        await expect(appDomainService.setCloudflareProxied("app-domain-1", true)).rejects.toThrow(
            "manages in Cloudflare",
        );
        mocks.findAppDomain.mockResolvedValue(appDomain("eu.shop.example.com"));
        await expect(appDomainService.setCloudflareProxied("app-domain-1", true)).rejects.toThrow("one level below it");
        await expect(appDomainService.setCloudflareProxied("app-domain-1", false)).resolves.toBeUndefined();
        expect(mocks.updateManyAppDomains).toHaveBeenCalledOnce();
        // A domain added below its zone's name is one level deeper for the certificate.
        mocks.findAppDomain.mockResolvedValue({
            ...appDomain("web.shop.example.com"),
            domain: {
                id: "domain-1",
                name: "shop.example.com",
                cloudflareZoneId: "zone-1",
                cloudflareZoneName: "example.com",
            },
        });
        await expect(appDomainService.setCloudflareProxied("app-domain-1", true)).rejects.toThrow(
            "Cloudflare's free certificate covers example.com and one level below it, not web.shop.example.com.",
        );
    });
});
