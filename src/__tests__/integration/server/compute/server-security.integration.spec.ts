import { createServer } from "node:net";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { cleanSecurityReport, securityReportAsJson } from "@/__tests__/server-security-test.utils";
import dataAccess from "@/server/adapters/db.client";
import exposureScanService from "@/server/compute/exposure-scan.service";
import securityPolicyService from "@/server/compute/security-policy.service";
import serverSecurityService from "@/server/compute/server-security.service";
import { serverSecurityReportZodModel } from "@/shared/model/server-security-report.model";
import { required } from "@/shared/utils/required.utils";

describe("Server security with PostgreSQL", () => {
    createPrismaTestContext("server-security");

    // The desired state holds Fastploy's own address and Cloudflare's ranges, which load from the internet in the
    // background on first use. An answer that lands mid-test changes the revision under the test, so the test runs
    // offline: the address stays unknown and the published fallback ranges apply.
    beforeEach(() => {
        (globalThis as { fastployControlPlaneAddress?: unknown }).fastployControlPlaneAddress = undefined;
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function enrolledServer() {
        const { compute } = await createTestOrganizationAndCompute("security");
        const nodeId = crypto.randomUUID();
        await dataAccess.client.computeNode.create({
            data: {
                id: nodeId,
                computeId: compute.id,
                name: "test-bed-1",
                privateIp: "10.206.140.1",
                observedPublicIpv4: "127.0.0.1",
                networkInterface: "wg0",
                agentCredentialHash: crypto.randomUUID(),
                status: "ACTIVE",
                agentVersion: "0.3.0",
            },
        });
        const node = { id: nodeId, name: "test-bed-1", computeId: compute.id };
        return { compute, nodeId, node };
    }

    it("stores a report as sent over HTTP, then shows its findings with the Compute's App public ports", async () => {
        const { compute, nodeId, node } = await enrolledServer();
        const report = cleanSecurityReport(new Date());
        report.updates.securityCount = 1;
        report.updates.securityPackages = ["openssl"];

        await serverSecurityService.storeReport(
            node,
            serverSecurityReportZodModel.parse(JSON.parse(JSON.stringify(securityReportAsJson(report)))),
        );
        await dataAccess.client.serverExposureScan.create({
            data: {
                nodeId,
                address: "127.0.0.1",
                openTcpPorts: [80, 443, 30432],
                scannedPorts: 80,
                scannedAt: new Date(),
            },
        });

        const view = await serverSecurityService.getComputeSecurity(compute.id);

        expect(view.servers).toHaveLength(1);
        expect(view.servers[0]).toMatchObject({ status: "REPORTED", score: 83, state: "NEEDS_ATTENTION" });
        expect(view.servers[0].findings.map(({ id }) => id)).toEqual(["exposed-port:tcp:30432", "security-updates"]);

        const { project, environment } = await createTestProjectAndEnvironment(
            "security",
            compute.organizationId,
            compute.id,
        );
        const app = await dataAccess.client.app.create({
            data: { name: "db", projectId: project.id, environmentId: environment.id },
        });
        await dataAccess.client.appPublicPort.create({
            data: { appId: app.id, computeId: compute.id, port: 5432, publicPort: 30432 },
        });
        const exposed = await serverSecurityService.getComputeSecurity(compute.id);
        expect(exposed.servers[0].findings.map(({ id }) => id)).toEqual(["security-updates"]);

        // PostgreSQL's port is a finding until a public database stands behind it, which it then names.
        await dataAccess.client.serverExposureScan.update({
            where: { nodeId },
            data: { openTcpPorts: [80, 443, 5432, 30432] },
        });
        const unexplained = await serverSecurityService.getComputeSecurity(compute.id);
        expect(unexplained.servers[0].findings.map(({ id }) => id)).toContain("exposed-port:tcp:5432");
        await dataAccess.client.app.create({
            data: {
                name: "orders",
                appType: "POSTGRES",
                publicDomain: "orders.security.fastploy.app",
                projectId: project.id,
                environmentId: environment.id,
            },
        });
        const explained = await serverSecurityService.getComputeSecurity(compute.id);
        expect(explained.servers[0].findings.map(({ id }) => id)).toEqual(["security-updates"]);
        expect(explained.servers[0].summary?.openTcpPorts).toContainEqual({
            port: 5432,
            purpose: `Public PostgreSQL: orders (${environment.name})`,
        });

        const alerts = await serverSecurityService.findingsForActiveServers();
        expect(alerts.map(({ id, organizationId }) => ({ id, organizationId }))).toEqual([
            { id: nodeId, organizationId: compute.organizationId },
        ]);
    });

    /** The desired state the Server's security.desired work carries. */
    async function desiredFor(nodeId: string) {
        return required(await securityPolicyService.desiredStateFor(nodeId));
    }

    it("hands the Standard lockdown to a new Server at once, with SSH closed until someone opens it", async () => {
        const { compute, nodeId } = await enrolledServer();

        const desired = await desiredFor(nodeId);

        expect(desired).toMatchObject({ lockdown: "STANDARD", trustedInterfaces: ["wg0"] });
        expect(desired.rules.some(({ portStart }) => portStart === 22)).toBe(false);
        expect(await dataAccess.client.computeFirewallRule.count({ where: { computeId: compute.id } })).toBe(0);
    });

    it("closes a temporary rule at its time, then deletes it and wakes the Server", async () => {
        const { compute, nodeId, node } = await enrolledServer();
        const { revision: closed } = await desiredFor(nodeId);
        await securityPolicyService.addRule(compute.id, { ports: "22", protocol: "TCP", keepOpen: "HOUR" });
        await securityPolicyService.addRule(compute.id, { ports: "8443", protocol: "TCP", keepOpen: "ALWAYS" });
        const open = await desiredFor(nodeId);
        expect(open.rules).toContainEqual({ protocol: "tcp", portStart: 22, portEnd: 22, source: "" });
        // Between polls the state stays the same, so the Server applies it once.
        expect((await desiredFor(nodeId)).revision).toBe(open.revision);
        const temporary = await dataAccess.client.computeFirewallRule.findFirstOrThrow({ where: { portStart: 22 } });
        const opened = temporary.expiresAt?.getTime() ?? 0;
        expect(opened - Date.now()).toBeGreaterThan(59 * 60_000);
        expect((await securityPolicyService.getView(compute.id)).rules).toContainEqual(
            expect.objectContaining({ ports: "22", expiresAt: temporary.expiresAt?.toISOString() }),
        );

        // Its hour passed: the Servers drop it before the cleanup runs.
        await dataAccess.client.computeFirewallRule.update({
            where: { id: temporary.id },
            data: { expiresAt: new Date(Date.now() - 1000) },
        });
        const expired = await securityPolicyService.desiredStateFor(nodeId);
        expect(expired?.rules.some(({ portStart }) => portStart === 22)).toBe(false);
        expect(expired?.revision).not.toBe(open.revision);
        expect(expired?.revision).not.toBe(closed);
        expect((await securityPolicyService.getView(compute.id)).rules.some(({ ports }) => ports === "22")).toBe(false);
        // An identical rule may be added again while the closed one waits for the cleanup.
        await securityPolicyService.addRule(compute.id, { ports: "22", protocol: "TCP", keepOpen: "DAY" });
        await dataAccess.client.computeFirewallRule.deleteMany({
            where: { portStart: 22, expiresAt: { gt: new Date() } },
        });

        await apply(node, required(expired).revision);
        await securityPolicyService.deleteExpiredRules();
        const left = await dataAccess.client.computeFirewallRule.findMany({ where: { computeId: compute.id } });
        expect(left.map(({ portStart }) => portStart)).toEqual([8443]);
        expect((await securityPolicyService.desiredStateFor(nodeId))?.revision).toBe(expired?.revision);
    });

    /** Records an applied revision, then the report the Server sends after it. */
    async function apply(node: { id: string; name: string; computeId: string }, revision: string) {
        await securityPolicyService.recordResultFor(node.id, { revision, sshPasswordKept: false });
        await serverSecurityService.storeReport(node, cleanSecurityReport(new Date()));
    }

    it("gives an applied Server a new state when a rule changes, and shows how it applied it", async () => {
        const { compute, nodeId, node } = await enrolledServer();
        const { revision } = await desiredFor(nodeId);
        await apply(node, revision);

        await securityPolicyService.addRule(compute.id, {
            ports: "5432",
            protocol: "TCP",
            source: "203.0.113.7",
            keepOpen: "ALWAYS",
        });
        const changed = await desiredFor(nodeId);

        expect(changed.revision).not.toBe(revision);
        expect(changed.rules).toContainEqual({
            protocol: "tcp",
            portStart: 5432,
            portEnd: 5432,
            source: "203.0.113.7",
        });
        expect((await securityPolicyService.getView(compute.id)).servers).toEqual([
            expect.objectContaining({ nodeId, status: "APPLYING" }),
        ]);
        await securityPolicyService.recordResultFor(nodeId, {
            revision: changed.revision,
            error: "firewall: refused",
            sshPasswordKept: true,
        });
        const failed = await securityPolicyService.getView(compute.id);
        expect(failed.servers[0]).toMatchObject({
            status: "FAILED",
            error: "firewall: refused",
            sshPasswordKept: true,
        });
        const ruleId = required(failed.rules.find((row) => row.ports === "5432")).id;
        // Another Compute cannot delete it, and deleting it returns what it opened.
        await expect(securityPolicyService.deleteRule(crypto.randomUUID(), ruleId)).rejects.toThrow(
            "Firewall rule not found.",
        );
        await expect(securityPolicyService.deleteRule(compute.id, ruleId)).resolves.toMatchObject({
            protocol: "TCP",
            portStart: 5432,
            portEnd: 5432,
        });
        expect(await dataAccess.client.computeFirewallRule.count({ where: { computeId: compute.id } })).toBe(0);
        await expect(securityPolicyService.deleteRule(compute.id, ruleId)).rejects.toThrow("Firewall rule not found.");
    });

    it("stores an outside scan of the Server's address", async () => {
        const { compute, nodeId, node } = await enrolledServer();
        // The scan waits until the Server's firewall matches what Fastploy opens.
        await apply(node, (await securityPolicyService.desiredStateFor(nodeId))?.revision ?? "");
        const listener = createServer((socket) => socket.end());
        await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
        const address = listener.address();
        const port = typeof address === "object" && address ? address.port : 0;
        const report = cleanSecurityReport(new Date());
        report.listening.push({ protocol: "tcp", address: "0.0.0.0", port, processes: ["node"], scope: "public" });
        const facts = { facts: securityReportAsJson(report), collectedAt: new Date(), receivedAt: new Date() };
        // Applying the firewall already sent a report; this one adds the listener.
        await dataAccess.client.serverSecurityReport.upsert({
            where: { nodeId },
            create: { nodeId, ...facts },
            update: facts,
        });
        try {
            await exposureScanService.scanServer({ id: nodeId, computeId: compute.id, address: "127.0.0.1" });
        } finally {
            listener.close();
        }

        const scan = await dataAccess.client.serverExposureScan.findUniqueOrThrow({ where: { nodeId } });
        expect(scan.openTcpPorts).toContain(port);
        expect(scan.address).toBe("127.0.0.1");
        // Every port on the loopback answers or refuses at once, so nothing is blocked.
        expect(scan.blockedTcpPorts).toEqual([]);

        // A scan that found web traffic blocked in front of the Server shows it until the port answers again.
        await dataAccess.client.serverExposureScan.update({ where: { nodeId }, data: { blockedTcpPorts: [443] } });
        const blocked = await serverSecurityService.getComputeSecurity(compute.id);
        expect(blocked.servers[0].findings.map(({ id }) => id)).toContain("blocked-port:tcp:443");
        await dataAccess.client.serverExposureScan.update({ where: { nodeId }, data: { blockedTcpPorts: [] } });
        const reachable = await serverSecurityService.getComputeSecurity(compute.id);
        expect(reachable.servers[0].findings.map(({ id }) => id)).not.toContain("blocked-port:tcp:443");
    });
});
