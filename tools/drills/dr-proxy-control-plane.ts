/**
 * The control plane's side of the proxy drill (tools/drills/dr-proxy.sh), on a throwaway database with every migration
 * applied: the real certificate service and proxy document, no stand-in.
 *
 *   tsx tools/drills/dr-proxy-control-plane.ts plan SEALING_KEY SERVER ADDRESS PUBLIC_IP OUT   seed a Compute whose
 *       Server is SERVER (sealing key SEALING_KEY, public address PUBLIC_IP, which the Route's DNS-only record names)
 *       with a Route to a Replica at ADDRESS, order its certificate from Let's Encrypt through the Compute's
 *       delegation, and write that Server's proxy.config payload to OUT
 *   tsx tools/drills/dr-proxy-control-plane.ts cleanup                                 remove the records the drill wrote
 *
 * It needs DATABASE_URL, FP_ENCRYPTION_KEY and the platform domain's settings (FP_PLATFORM_DOMAIN,
 * FP_CLOUDFLARE_ZONE_ID, FP_CLOUDFLARE_DNS_API_TOKEN_FILE). DRILL_LABEL names the Compute's label below the platform
 * domain (`drill-proxy` by default); the Route is `web.<label>.<platform domain>`.
 */
import { writeFile } from "node:fs/promises";
import cloudflareDnsAdapter from "@/server/adapters/cloudflare-dns.adapter";
import dataAccess from "@/server/adapters/db.client";
import acmeDelegationService from "@/server/domains/acme-delegation.service";
import certificateService from "@/server/domains/certificate.service";
import generatedDomainService from "@/server/domains/generated-domain.service";
import proxyConfigService from "@/server/runtime/proxy-config.service";

const label = process.env.DRILL_LABEL ?? "drill-proxy";
const ORIGIN_PORT = 8080;

async function plan(sealingKey: string, serverName: string, address: string, publicIp: string, out: string) {
    const client = dataAccess.client;
    const organization = await client.organization.create({
        data: {
            id: crypto.randomUUID(),
            name: "Proxy drill",
            slug: `proxy-drill-${crypto.randomUUID()}`,
            createdAt: new Date(),
        },
    });
    const compute = await client.compute.create({
        data: {
            organizationId: organization.id,
            name: "Proxy drill",
            status: "READY",
            generation: 2,
            addressLabel: label,
        },
    });
    const server = await client.computeNode.create({
        data: {
            computeId: compute.id,
            name: serverName,
            role: "WORKER_SERVER",
            status: "ACTIVE",
            generation: 2,
            // The stand-in control plane holds the session; this database only needs a well-formed key.
            identityPublicKey: `ed25519:${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`,
            sealingPublicKey: sealingKey,
            capabilities: ["proxy"],
        },
    });
    const project = await client.project.create({ data: { name: "Proxy drill", organizationId: organization.id } });
    const environment = await client.environment.create({
        data: {
            id: crypto.randomUUID(),
            organizationId: organization.id,
            projectId: project.id,
            computeId: compute.id,
            name: "Production",
            slug: "production",
        },
    });
    const app = await client.app.create({
        data: { name: "web", projectId: project.id, environmentId: environment.id, securityHeaders: true },
    });
    const hostname = `web.${await generatedDomainService.computeDomain(compute.id)}`;
    await client.appDomain.create({ data: { hostname, port: ORIGIN_PORT, appId: app.id } });
    // Under the Compute's comment, so cleanup's unpublishCompute removes it with the delegation.
    await cloudflareDnsAdapter.syncRecords("A", hostname, [publicIp], `Fastploy Compute ${compute.id}`);
    await client.replica.create({
        data: {
            id: "r-drill1",
            appId: app.id,
            environmentId: environment.id,
            serverId: server.id,
            phase: "RUNNING",
            ready: true,
            address,
            ports: [ORIGIN_PORT],
        },
    });

    const started = Date.now();
    await certificateService.reconcile();
    const certificate = await client.certificate.findFirstOrThrow({ where: { computeId: compute.id } });
    if (certificate.status !== "ISSUED") throw new Error(`The certificate was not issued: ${certificate.lastError}`);
    console.log(
        `Issued ${certificate.names.join(", ")} in ${Math.round((Date.now() - started) / 1000)} s, valid until ${certificate.notAfter?.toISOString()}, renewed from ${certificate.renewAt?.toISOString()}.`,
    );

    const desired = await proxyConfigService.desiredFor(server);
    if (!desired) throw new Error("No proxy document for the Server.");
    const document = desired.payload();
    await writeFile(out, JSON.stringify(document));
    console.log(
        `Proxy document ${desired.revision}: ${document.routes.map((route) => `${route.host} -> ${route.targets.map((target) => target.address).join(", ")}`).join("; ")}.`,
    );
    console.log(hostname);
}

/** Removes the drill Computes' records (the challenge delegation and the Route's address) and their challenge values. */
async function cleanup() {
    const computes = await dataAccess.client.compute.findMany({ where: { addressLabel: label }, select: { id: true } });
    for (const { id } of computes) {
        await generatedDomainService.unpublishCompute(id);
        const delegation = await dataAccess.client.acmeDelegation.findUnique({ where: { computeId: id } });
        if (delegation) await acmeDelegationService.clear(delegation);
    }
}

const [command, ...args] = process.argv.slice(2);
const run =
    command === "plan" && args.length === 5
        ? plan(args[0] ?? "", args[1] ?? "", args[2] ?? "", args[3] ?? "", args[4] ?? "")
        : command === "cleanup"
          ? cleanup()
          : Promise.reject(new Error("Usage: see the comment at the top of tools/drills/dr-proxy-control-plane.ts"));
run.then(
    () => dataAccess.client.$disconnect(),
    async (error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
        await dataAccess.client.$disconnect();
    },
);
