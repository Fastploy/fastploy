import { gunzipSync } from "node:zlib";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { cleanSecurityReport } from "@/__tests__/server-security-test.utils";
import dataAccess from "@/server/adapters/db.client";
import ipCountryService from "@/server/compute/ip-country.service";
import securityPolicyService from "@/server/compute/security-policy.service";
import serverSecurityService from "@/server/compute/server-security.service";
import trafficBlockingService from "@/server/compute/traffic-blocking.service";
import proxyConfigService from "@/server/runtime/proxy-config.service";
import { required } from "@/shared/utils/required.utils";

const countryRanges = {
    sha256: "dataset-1",
    month: "2026-10",
    countries: new Map([
        ["US", "3.0.0.0-3.0.0.255\n2600::-2600::ffff"],
        ["DE", "5.0.0.0-5.0.0.255"],
        // More ranges than a Compute may block.
        [
            "CN",
            Array.from({ length: 150_001 }, (_, index) => `1.${index >> 16}.${(index >> 8) & 255}.${index & 255}`).join(
                "\n",
            ),
        ],
    ]),
};

describe("Traffic blocking with PostgreSQL", () => {
    createPrismaTestContext("traffic-blocking");

    beforeEach(() => {
        vi.spyOn(ipCountryService, "ranges").mockResolvedValue(countryRanges);
        vi.spyOn(ipCountryService, "currentSha256").mockResolvedValue("dataset-1");
        vi.spyOn(ipCountryService, "currentMonth").mockResolvedValue("2026-10");
        // Cloudflare's live lists stay out of the test: the published fallback ranges apply.
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    async function enrolledServer(agentVersion = "0.6.0") {
        const { compute } = await createTestOrganizationAndCompute("blocking");
        const nodeId = crypto.randomUUID();
        await dataAccess.client.computeNode.create({
            data: {
                id: nodeId,
                computeId: compute.id,
                name: "test-bed-1",
                privateIp: "10.206.140.1",
                observedPublicIpv4: "203.0.113.10",
                networkInterface: "wg0",
                agentCredentialHash: crypto.randomUUID(),
                status: "ACTIVE",
                agentVersion,
            },
        });
        const credential = { id: nodeId, name: "test-bed-1", computeId: compute.id };
        return { compute, nodeId, credential };
    }

    const desired = async (nodeId: string) => required(await securityPolicyService.desiredStateFor(nodeId));

    it("blocks addresses and countries on every Server with a small desired state, and hands over the ranges once", async () => {
        const { compute, nodeId } = await enrolledServer();
        const empty = await desired(nodeId);
        expect(empty.blocking).toMatchObject({ addresses: [], countries: [], countryRangesHash: "" });

        await trafficBlockingService.addAddress(compute.id, {
            address: "198.51.100.77/24",
            note: "Scanner",
            expiry: "NEVER",
        });
        await trafficBlockingService.addAddress(compute.id, { address: "2001:DB8::1", expiry: "DAY" });
        await expect(
            trafficBlockingService.addAddress(compute.id, { address: "198.51.100.0/24", expiry: "NEVER" }),
        ).rejects.toThrow("198.51.100.0/24 is already blocked.");
        await expect(
            trafficBlockingService.addAddress(compute.id, { address: "10.0.0.1", expiry: "NEVER" }),
        ).rejects.toThrow(/never blocked/);
        await trafficBlockingService.setCountries(compute.id, ["US", "DE", "US"]);

        const state = await desired(nodeId);
        expect(state.revision).not.toBe(empty.revision);
        expect(state.blocking.addresses).toEqual(["198.51.100.0/24", "2001:db8::1"]);
        expect(state.blocking.countries).toEqual(["DE", "US"]);
        expect(state.blocking.exempt).toEqual(
            expect.arrayContaining(["203.0.113.10", "10.206.140.1", "173.245.48.0/20", "2606:4700::/32", "10.0.0.0/8"]),
        );
        // The ranges are not in the long poll's answer: only their hash is.
        expect(JSON.stringify(state).length).toBeLessThan(8_000);

        const body = required(
            await trafficBlockingService.countryRangesFor(compute.id, state.blocking.countryRangesHash),
        );
        expect(JSON.parse(gunzipSync(body).toString())).toEqual({
            hash: state.blocking.countryRangesHash,
            ranges: { DE: ["5.0.0.0-5.0.0.255"], US: ["3.0.0.0-3.0.0.255", "2600::-2600::ffff"] },
        });
        await expect(trafficBlockingService.countryRangesFor(compute.id, "an-older-hash")).resolves.toBeUndefined();

        // The proxy refuses what Cloudflare forwards from the countries and every address, ranges included.
        const proxyDocument = required(
            await proxyConfigService.desiredFor({
                id: nodeId,
                computeId: compute.id,
                sealingPublicKey: "age1unused",
                roles: ["ingress"],
                entranceAddress: null,
                entranceLeftAt: null,
                capabilities: ["proxy"],
            }),
        );
        expect(proxyDocument.payload().blocking).toEqual({
            countries: ["DE", "US"],
            addresses: ["198.51.100.0/24", "2001:db8::1"],
        });

        // Removing every block empties the Servers' sets.
        await trafficBlockingService.setCountries(compute.id, []);
        for (const { id } of await dataAccess.client.computeBlockedAddress.findMany({
            where: { computeId: compute.id },
        })) {
            await trafficBlockingService.removeAddress(compute.id, id);
        }
        expect((await desired(nodeId)).blocking).toMatchObject({ addresses: [], countries: [], countryRangesHash: "" });
        await expect(trafficBlockingService.removeAddress(compute.id, "missing")).rejects.toThrow(/not found/);
    });

    it("refuses countries it has no data for, or too many ranges, and says when DB-IP cannot be reached", async () => {
        const { compute } = await enrolledServer();
        await expect(trafficBlockingService.setCountries(compute.id, ["ZZ"])).rejects.toThrow(
            "DB-IP has no addresses for ZZ.",
        );
        await expect(trafficBlockingService.setCountries(compute.id, ["CN", "US"])).rejects.toThrow(/up to 150,000/);

        vi.spyOn(ipCountryService, "ranges").mockResolvedValue(undefined);
        vi.spyOn(ipCountryService, "refresh").mockRejectedValue(new Error("offline"));
        await expect(trafficBlockingService.setCountries(compute.id, ["US"])).rejects.toThrow(
            /could not be downloaded/,
        );
        expect(await trafficBlockingService.settings(compute.id)).toEqual({ countries: [], cloudflareOnly: false });
    });

    it("waits for the Server Agent update before it counts a block as applied", async () => {
        const { compute, nodeId, credential } = await enrolledServer("0.5.0");
        const before = await desired(nodeId);
        await securityPolicyService.recordResultFor(credential.id, {
            revision: before.revision,
            sshPasswordKept: false,
        });
        expect((await securityPolicyService.getView(compute.id)).servers[0].status).toBe("APPLIED");

        await trafficBlockingService.addAddress(compute.id, { address: "198.51.100.7", expiry: "NEVER" });
        const after = await desired(nodeId);
        await securityPolicyService.recordResultFor(credential.id, {
            revision: after.revision,
            sshPasswordKept: false,
        });

        expect((await securityPolicyService.getView(compute.id)).servers[0].status).toBe("UPDATE_AGENT");
        expect(
            (await trafficBlockingService.getView(compute.id, { address: null, country: null })).outdatedServers,
        ).toEqual(["test-bed-1"]);
    });

    it("opens web traffic only to Cloudflare once someone confirms what stops answering", async () => {
        const { compute, nodeId } = await enrolledServer();
        const { project, environment } = await createTestProjectAndEnvironment(
            "blocking",
            compute.organizationId,
            compute.id,
        );
        const app = await dataAccess.client.app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        await dataAccess.client.appDomain.create({
            data: { appId: app.id, hostname: "web.acme.fastploy.app", port: 3000 },
        });

        await expect(trafficBlockingService.setCloudflareOnly(compute.id, true, false)).rejects.toThrow(/Confirm/);
        const view = await trafficBlockingService.getView(compute.id, { address: null, country: "DE" });
        expect(view.cloudflareOnlyImpact).toEqual({
            generatedDomains: ["web.acme.fastploy.app"],
            unproxiedHostnames: [],
            environmentPreviews: 0,
        });

        await trafficBlockingService.setCloudflareOnly(compute.id, true, true);
        const rules = (await desired(nodeId)).rules.filter(({ portStart }) => portStart === 80 || portStart === 443);
        expect(rules.length).toBeGreaterThan(40);
        expect(rules.every(({ source }) => source !== "")).toBe(true);
        expect(rules).toContainEqual({ protocol: "tcp", portStart: 443, portEnd: 443, source: "203.0.113.10" });
        expect(rules).toContainEqual({ protocol: "tcp", portStart: 80, portEnd: 80, source: "173.245.48.0/20" });
        const web = (await securityPolicyService.getView(compute.id)).rules.find(({ id }) => id === "web-traffic");
        expect(web?.source).toBe("Cloudflare");

        await trafficBlockingService.setCloudflareOnly(compute.id, false, false);
        expect((await desired(nodeId)).rules).toContainEqual({
            protocol: "tcp",
            portStart: 443,
            portEnd: 443,
            source: "",
        });
    });

    it("never hides a Server from the outside scan: Fastploy's address is exempt, and Cloudflare-only web ports are not called blocked", async () => {
        const { compute, nodeId, credential } = await enrolledServer();
        (globalThis as { fastployControlPlaneAddress?: unknown }).fastployControlPlaneAddress = undefined;
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: string) =>
                url.includes("cdn-cgi/trace")
                    ? new Response("fl=1\nip=192.0.2.50\nts=1\n")
                    : Promise.reject(new Error("offline")),
            ),
        );
        await trafficBlockingService.setCountries(compute.id, ["US"]);
        await vi.waitFor(async () => expect((await desired(nodeId)).blocking.exempt).toContain("192.0.2.50"));

        await trafficBlockingService.setCloudflareOnly(compute.id, true, true);
        const state = await desired(nodeId);
        expect(state.rules).toContainEqual({ protocol: "tcp", portStart: 443, portEnd: 443, source: "192.0.2.50" });
        const intended = await serverSecurityService.intendedTcpPorts(nodeId, compute.id);
        expect(intended).not.toContainEqual([443, 443]);
        expect(intended).not.toContainEqual([80, 80]);

        // A scan from outside Cloudflare that finds 80 and 443 silent raises no "blocked" finding.
        await securityPolicyService.recordResultFor(credential.id, {
            revision: state.revision,
            sshPasswordKept: false,
        });
        await serverSecurityService.storeReport(credential, cleanSecurityReport(new Date()));
        await dataAccess.client.serverExposureScan.create({
            data: {
                nodeId,
                address: "203.0.113.10",
                openTcpPorts: [],
                blockedTcpPorts: [80, 443],
                scannedPorts: 80,
                scannedAt: new Date(),
            },
        });
        const findings = (await serverSecurityService.getComputeSecurity(compute.id)).servers[0].findings;
        expect(findings.map(({ id }) => id).filter((id) => id.startsWith("blocked-port"))).toEqual([]);
    });

    it("adds the drops each report carries to daily totals, and forgets expired blocks and old days", async () => {
        const { compute, credential } = await enrolledServer();
        const report = cleanSecurityReport(new Date());
        report.firewall.blockedDrops = { US: 120, DE: 5, addresses: 7, "bad key": 9 };
        await serverSecurityService.storeReport(credential, report);
        report.firewall.blockedDrops = { US: 30 };
        await serverSecurityService.storeReport(credential, report);

        const now = new Date();
        await dataAccess.client.computeBlockedTrafficDay.create({
            data: {
                computeId: compute.id,
                day: new Date(now.getTime() - 120 * 24 * 60 * 60_000),
                source: "FR",
                packets: BigInt(1),
            },
        });
        const view = await trafficBlockingService.getView(compute.id, { address: null, country: null });
        expect(view.activity).toEqual({
            days: 30,
            countries: [
                { country: "US", packets: 150 },
                { country: "DE", packets: 5 },
            ],
            addressPackets: 7,
        });

        const expired = await dataAccess.client.computeBlockedAddress.create({
            data: { computeId: compute.id, address: "198.51.100.7", expiresAt: new Date(now.getTime() - 1000) },
        });
        expect((await trafficBlockingService.desiredFor(compute.id)).blocking.addresses).toEqual([]);
        await trafficBlockingService.reconcile(now);
        expect(await dataAccess.client.computeBlockedAddress.findUnique({ where: { id: expired.id } })).toBeNull();
        expect(await dataAccess.client.computeBlockedTrafficDay.count({ where: { computeId: compute.id } })).toBe(3);
    });

    it("replaces an expired block of the same address and warns the viewer about their own", async () => {
        const { compute } = await enrolledServer();
        await dataAccess.client.computeBlockedAddress.create({
            data: { computeId: compute.id, address: "198.51.100.7", expiresAt: new Date(Date.now() - 1000) },
        });
        await trafficBlockingService.addAddress(compute.id, { address: "198.51.100.7", note: "Again", expiry: "HOUR" });
        const view = await trafficBlockingService.getView(compute.id, { address: "198.51.100.7", country: null });
        expect(view.addresses).toEqual([expect.objectContaining({ address: "198.51.100.7", note: "Again" })]);
        expect(view.viewer.addressBlocked).toBe(true);
    });
});
