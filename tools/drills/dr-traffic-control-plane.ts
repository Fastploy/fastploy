/**
 * The control plane's side of the traffic drill (tools/drills/dr-traffic.sh), run against the same database as
 * the real control plane the drill starts (API, worker and Agent gateway), whose worker carries out every rollout:
 *
 *   tsx tools/drills/dr-traffic-control-plane.ts compute LABEL                  a generation 2 Compute; prints its ID
 *   tsx tools/drills/dr-traffic-control-plane.ts setup-code COMPUTE             a one-hour setup code for one Server
 *   tsx tools/drills/dr-traffic-control-plane.ts domain COMPUTE                 the Compute's domain
 *   tsx tools/drills/dr-traffic-control-plane.ts app COMPUTE IMAGE PORT CHAIN KEY
 *       an image App with two Replicas and a Route on web.<compute domain> to PORT, and the Compute's wildcard
 *       certificate from the PEM files CHAIN (leaf first) and KEY, kept as an issued one the worker never orders;
 *       prints the App's ID and the hostname
 *   tsx tools/drills/dr-traffic-control-plane.ts certificate COMPUTE CHAIN KEY  the wildcard certificate again
 *   tsx tools/drills/dr-traffic-control-plane.ts deploy APP                     a deploy of the App, waited for; prints
 *       one JSON line: the Deployment's status, how long it took, and when each Replica it replaced left the rotation
 *       and its drain time started (`drainingAt`)
 *   tsx tools/drills/dr-traffic-control-plane.ts servers COMPUTE                each Server's status, capabilities and
 *       applied revisions, as JSON
 *   tsx tools/drills/dr-traffic-control-plane.ts cron APP                       a Cron job of the App every minute,
 *       placed on a Server at once (the Server-loss drill); prints its ID
 *
 * It needs the control plane's environment (DATABASE_URL, FP_ENCRYPTION_KEY, FP_PLATFORM_DOMAIN).
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import dataAccess from "@/server/adapters/db.client";
import appService from "@/server/apps/app.service";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import acmeDelegationService from "@/server/domains/acme-delegation.service";
import generatedDomainService from "@/server/domains/generated-domain.service";
import appJobService from "@/server/jobs/app-job.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";

const DEPLOY_TIMEOUT_MS = 10 * 60_000;
const client = () => dataAccess.client;

async function compute(label: string) {
    const organization = await client().organization.create({
        data: {
            id: crypto.randomUUID(),
            name: "Traffic drill",
            slug: `traffic-drill-${crypto.randomUUID()}`,
            createdAt: new Date(),
        },
    });
    const created = await client().compute.create({
        data: {
            organizationId: organization.id,
            name: "Traffic drill",
            status: "READY",
            generation: 2,
            addressLabel: label,
        },
    });
    console.log(created.id);
}

async function setupCode(computeId: string) {
    console.log(await serverEnrollmentService.issueSetupCode(computeId));
}

async function app(computeId: string, image: string, port: string, chainFile: string, keyFile: string) {
    const target = await client().compute.findUniqueOrThrow({ where: { id: computeId } });
    const project = await client().project.create({
        data: { name: "Traffic drill", organizationId: target.organizationId },
    });
    const environment = await client().environment.create({
        data: {
            id: crypto.randomUUID(),
            organizationId: target.organizationId,
            projectId: project.id,
            computeId,
            name: "Production",
            slug: "production",
        },
    });
    const saved = await appService.save({
        name: "web",
        projectId: project.id,
        environmentId: environment.id,
        sourceType: "CONTAINER",
        containerImageSource: image,
        replicas: 2,
    });
    const domain = await generatedDomainService.computeDomain(computeId);
    const hostname = `web.${domain}`;
    await client().appDomain.create({ data: { hostname, port: Number(port), appId: saved.id } });
    await certificate(computeId, chainFile, keyFile);
    console.log(`${saved.id} ${hostname}`);
}

/** The Compute's wildcard certificate from PEM files, kept as an issued one the worker never orders. */
async function certificate(computeId: string, chainFile: string, keyFile: string) {
    const domain = await generatedDomainService.computeDomain(computeId);
    const delegation = await acmeDelegationService.forCompute(computeId);
    const chain = await readFile(chainFile, "utf8");
    const now = new Date();
    const later = new Date(now.getTime() + 365 * 86_400_000);
    const names = [`*.${domain}`];
    const issued = {
        status: "ISSUED",
        chain,
        fingerprint: createHash("sha256").update(chain).digest("hex"),
        encryptedKey: CryptoUtils.encrypt(await readFile(keyFile, "utf8")),
        issuedAt: now,
        notAfter: later,
        renewAt: later,
        nextAttemptAt: later,
        lastError: null,
        failures: 0,
    };
    // The worker may have made the wildcard's row already, waiting to order it.
    await client().certificate.upsert({
        where: { computeId_names: { computeId, names } },
        create: { computeId, delegationId: delegation.id, names, ...issued },
        update: issued,
    });
}

/** Notes when each Replica of `before` that left the rotation started its drain time. */
async function noteDrained(before: { id: string }[], drained: Map<string, string>) {
    const rows = await client().replica.findMany({
        where: { id: { in: before.map((replica) => replica.id) }, drainingAt: { not: null } },
        select: { id: true, drainingAt: true },
    });
    for (const row of rows) drained.set(row.id, row.drainingAt?.toISOString() ?? "");
}

async function deploy(appId: string) {
    const before = await client().replica.findMany({ where: { appId, desiredState: "RUN" }, select: { id: true } });
    const started = Date.now();
    const id = await appService.buildAndDeploy(appId);
    const drained = new Map<string, string>();
    for (;;) {
        await noteDrained(before, drained);
        const deployment = await client().appDeployment.findUniqueOrThrow({ where: { id } });
        if (!["PENDING", "BUILDING", "DEPLOYING"].includes(deployment.status)) {
            console.log(
                JSON.stringify({
                    deployment: id,
                    status: deployment.status,
                    error: deployment.errorMessage,
                    seconds: Math.round((Date.now() - started) / 100) / 10,
                    drained: Object.fromEntries(drained),
                }),
            );
            return;
        }
        if (Date.now() - started > DEPLOY_TIMEOUT_MS) throw new Error(`Deployment ${id} did not end in 10 minutes.`);
        await delay(250);
    }
}

async function servers(computeId: string) {
    const rows = await client().computeNode.findMany({
        where: { computeId },
        select: {
            name: true,
            status: true,
            capabilities: true,
            proxyAppliedRevision: true,
            netAppliedRevision: true,
            workloadsAppliedRevision: true,
        },
        orderBy: { name: "asc" },
    });
    console.log(JSON.stringify(rows));
}

async function cron(appId: string) {
    const job = await appJobService.save(appId, {
        name: "drill-tick",
        schedule: "* * * * *",
        command: "/bin/echo-server --version",
        enabled: true,
        timeoutMinutes: 1,
    });
    console.log(job.id);
}

const commands: Record<string, (...args: string[]) => Promise<void>> = {
    compute: (label) => compute(label),
    "setup-code": (id) => setupCode(id),
    domain: async (id) => console.log(await generatedDomainService.computeDomain(id)),
    certificate: (id, chain, key) => certificate(id, chain, key),
    app: (id, image, port, chain, key) => app(id, image, port, chain, key),
    deploy: (id) => deploy(id),
    servers: (id) => servers(id),
    cron: (id) => cron(id),
};

const [command = "", ...given] = process.argv.slice(2);
// Every argument a command takes, a missing one empty.
const args = Array.from({ length: Math.max(given.length, 5) }, (_, index) => given[index] ?? "");
const run =
    commands[command]?.(...args) ?? Promise.reject(new Error("Usage: see the top of dr-traffic-control-plane.ts"));
run.then(
    () => dataAccess.client.$disconnect(),
    async (error: unknown) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
        await dataAccess.client.$disconnect();
    },
);
