import type { AppDomain, Domain, Prisma } from "@prisma/client";
import { getDomain } from "tldts";
import * as z from "zod";
import {
    type AppDomainStatus,
    cloudflareSslMessage,
    hostnameZodModel,
    pathPrefixZodModel,
} from "@/shared/model/app-domain.model";
import { cloudflareCovers, describeDnsAnswers } from "@/shared/model/domain.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { DomainDnsUnavailableError } from "../adapters/domain-dns.adapter";
import appSourceOwnershipService, { type WriteSource } from "../apps/app-source-ownership.service";
import { entranceAddresses } from "../compute/entrance.utils";
import { signalCompute } from "../compute/security-policy.service";
import { dlog } from "../deployments/deployment-logs.service";
import { liveChanges } from "../utils/live-changes.utils";
import certificateService, { type CertificateStatus } from "./certificate.service";
import { coveredByDomainCertificate } from "./certificate-name.utils";
import cloudflareDomainService from "./cloudflare-domain.service";
import { type DnsTarget, reachesCompute, resolveDnsTarget } from "./dns-target.utils";
import domainService from "./domain.service";
import { environmentLabel } from "./domain-name.utils";
import generatedDomainService from "./generated-domain.service";
import { claimOnSave, claimVerified, heldMessage, holderElsewhere } from "./hostname-claim.utils";

const ACTIVE_RECHECK_INTERVAL_MS = 15 * 60_000;
const NOT_SERVING = "HTTPS is ready. The App serves traffic once one of its Replicas runs.";
const APP_STOPPED = "HTTPS is ready, but the App is stopped. Start the App to serve this domain.";
const APP_STARTING = "HTTPS is ready. The App is starting; this domain goes live once its Replicas are ready.";
const appPortNumberZodModel = z.number().int().min(1).max(65_535);

type AppDomainInput = { appId: string; id?: string; hostname: string; pathPrefix: string; port: number };
type AppDomainContext = Prisma.AppDomainGetPayload<{ include: typeof appDomainContextInclude }>;
type Evaluation = [AppDomainStatus, string | null] | [AppDomainStatus, string | null, CertificateStatus];

const appDomainContextInclude = {
    domain: true,
    app: {
        include: {
            appPorts: { select: { port: true } },
            environment: { include: { compute: { select: { id: true } } } },
        },
    },
} satisfies Prisma.AppDomainInclude;

/**
 * `sync` walks each App domain through one status: the domain's certificate delegation, the certificate, DNS, then
 * deployment. Certificates use the DNS challenge, so they survive a proxy in front. Generated domains share their
 * Compute's wildcard record and certificate, so they usually go straight to deployment.
 */
class AppDomainService {
    async save(organizationId: string, input: AppDomainInput, source?: WriteSource): Promise<AppDomain> {
        await appSourceOwnershipService.assertUnmanaged(dataAccess.client, input.appId, ["domains"], source);
        const hostname = hostnameZodModel.parse(input.hostname);
        const pathPrefix = pathPrefixZodModel.parse(input.pathPrefix);
        const app = await dataAccess.client.app.findFirst({
            where: { id: input.appId, project: { organizationId } },
            select: {
                id: true,
                projectId: true,
                environmentId: true,
                environment: { select: { computeId: true } },
                appPorts: { select: { port: true } },
            },
        });
        if (!app) throw new ServiceException("App not found.");
        if (!appPortNumberZodModel.safeParse(input.port).success) {
            throw new ServiceException("Enter a port from 1 to 65535.");
        }
        if (input.id) await this.assertEditable(input.id, app.id, hostname);
        const domain = await this.resolveDomain(organizationId, hostname, app.environment.computeId);
        if (domain) await this.onAppCompute(organizationId, domain, app.environment.computeId);
        const domainId = domain?.id ?? null;
        const data = { hostname, pathPrefix, port: input.port, domainId };
        try {
            // A new hostname in a Cloudflare-connected zone goes through Cloudflare, as Cloudflare's own records do.
            const appDomain = await this.write(organizationId, app, input.id, {
                ...data,
                ...(!input.id && { cloudflareProxied: await this.proxiedByDefault(hostname, domain) }),
            });
            // The apex and deeper hostnames need records of their own in a zone Fastploy manages.
            if (domainId) await cloudflareDomainService.sync(domainId);
            return appDomain;
        } finally {
            this.invalidate(app);
        }
    }

    private write(
        organizationId: string,
        app: { id: string; environmentId: string; appPorts: { port: number }[] },
        id: string | undefined,
        data: {
            hostname: string;
            pathPrefix: string;
            port: number;
            domainId: string | null;
            cloudflareProxied?: boolean;
        },
    ) {
        return dataAccess.client.$transaction(async (tx) => {
            const unverifiedIn = await claimOnSave(tx, {
                ...data,
                organizationId,
                environmentId: app.environmentId,
                appDomainId: id,
            });
            if (!app.appPorts.some(({ port }) => port === data.port)) {
                await tx.appPort.create({ data: { appId: app.id, port: data.port } });
            }
            return id
                ? tx.appDomain.update({ where: { id }, data: { ...data, unverifiedIn } })
                : tx.appDomain.create({ data: { ...data, unverifiedIn, appId: app.id } });
        });
    }

    /** Suggesting a taken name only to reject it on save would make people guess. */
    async availableGeneratedLabel(computeId: string, ...names: string[]): Promise<string> {
        return this.availableLabelBelow(await generatedDomainService.computeDomain(computeId), names);
    }

    private async availableLabelBelow(computeDomain: string, names: string[]): Promise<string> {
        const base = generatedDomainService.suggestLabel(...names) || "app";
        const near = { startsWith: base, endsWith: `.${computeDomain}` };
        // Public databases take names in the same place as web Apps.
        const [domains, databases] = await Promise.all([
            dataAccess.client.appDomain.findMany({ where: { hostname: near }, select: { hostname: true } }),
            dataAccess.client.app.findMany({ where: { publicDomain: near }, select: { publicDomain: true } }),
        ]);
        const taken = new Set([
            ...domains.map(({ hostname }) => hostname),
            ...databases.map(({ publicDomain }) => publicDomain),
        ]);
        for (let index = 1; ; index++) {
            const suffix = index === 1 ? "" : `-${index}`;
            const label = `${base.slice(0, 63 - suffix.length).replace(/-+$/, "")}${suffix}`;
            if (!taken.has(`${label}.${computeDomain}`)) return label;
        }
    }

    /**
     * So its first deploy ends with a working URL. Databases, Apps with no TCP port, such as one that listens only on
     * UDP, and Apps that already have a domain are skipped.
     */
    async assignGeneratedDomain(
        organizationId: string,
        appId: string,
        prefix?: string,
        fallbackPort?: number,
    ): Promise<AppDomain | undefined> {
        const app = await this.generatedDomainApp(organizationId, appId);
        const port = app ? firstTcpPort(app, fallbackPort) : undefined;
        if (app?.appType !== "APP" || app.domains.length > 0 || port === undefined) return undefined;
        // Fastploy assigns it, as fastploy.yaml's apply does when the file lists no domains.
        return this.createGeneratedDomain(organizationId, appId, app, port, prefix, { source: "stack" });
    }

    /** Refused while fastploy.yaml sets the App's domains, as every other domain change is. */
    async generateDomain(organizationId: string, appId: string): Promise<AppDomain> {
        const app = await this.generatedDomainApp(organizationId, appId);
        if (!app) throw new ServiceException("App not found.");
        if (app.appType !== "APP") throw new ServiceException("Only Apps get a generated domain.");
        if (app.domains.some(({ domainId }) => domainId === null))
            throw new ServiceException("This App already has a generated domain.");
        const port = firstTcpPort(app);
        if (port === undefined) throw new ServiceException("Add a TCP port the App listens on first.");
        return this.createGeneratedDomain(organizationId, appId, app, port, undefined, undefined);
    }

    private generatedDomainApp(organizationId: string, appId: string) {
        return dataAccess.client.app.findFirst({
            where: { id: appId, project: { organizationId } },
            select: {
                name: true,
                appType: true,
                appPorts: { select: { port: true, protocol: true }, orderBy: [{ createdAt: "asc" }, { port: "asc" }] },
                domains: { select: { domainId: true } },
                environment: { select: { computeId: true, type: true, slug: true } },
            },
        });
    }

    private async createGeneratedDomain(
        organizationId: string,
        appId: string,
        app: { name: string; environment: { computeId: string; type: string; slug: string } },
        port: number,
        prefix: string | undefined,
        source: WriteSource | undefined,
    ) {
        // Read once: the label and the hostname are both below it.
        const computeDomain = await generatedDomainService.computeDomain(app.environment.computeId);
        const label = await this.availableLabelBelow(computeDomain, [
            ...(prefix ? [prefix, app.name] : [app.name]),
            ...environmentLabel(app.environment),
        ]);
        return this.save(
            organizationId,
            { appId, hostname: `${label}.${computeDomain}`, pathPrefix: "/", port },
            source,
        );
    }

    /**
     * A stopped App serves nothing, so its domains say so at once rather than at their next 15-minute check, and
     * not as waiting for a deploy, which keeps it stopped; they go live again once it runs, at the latest with the
     * minute's reconcile.
     */
    async appStopped(app: { id: string; projectId: string }) {
        const { count } = await dataAccess.client.appDomain.updateMany({
            where: { appId: app.id, status: { in: ["ACTIVE", "WAITING_FOR_DEPLOYMENT", "STARTING"] } },
            data: { status: "APP_STOPPED", statusMessage: APP_STOPPED },
        });
        if (count > 0) this.invalidate(app);
    }

    /**
     * A Start rolls out what was deployed, so a stopped App's domains read Starting until its acceptance puts them
     * live; a Start that fails leaves them to `syncWaitingForApp`.
     */
    async appStarting(app: { id: string; projectId: string }) {
        const { count } = await dataAccess.client.appDomain.updateMany({
            where: { appId: app.id, status: "APP_STOPPED" },
            data: { status: "STARTING", statusMessage: APP_STARTING },
        });
        if (count > 0) this.invalidate(app);
    }

    /**
     * The App's domains that wait for it to run, and those never checked, such as the generated domain of a new App
     * whose first rollout comes before the minute's reconcile. The minute's reconcile retries.
     */
    async syncWaitingForApp(appId: string) {
        const domains = await dataAccess.client.appDomain.findMany({
            where: {
                appId,
                OR: [
                    { status: { in: ["WAITING_FOR_DEPLOYMENT", "APP_STOPPED", "STARTING"] } },
                    { lastCheckedAt: null },
                ],
            },
            select: { id: true },
        });
        for (const { id } of domains) {
            // One at a time: each sync reads DNS and may write Cloudflare records the next one reads.
            await this.sync(id).catch((error: unknown) =>
                console.warn("[App domains] Sync deferred", id, error instanceof Error ? error.message : error),
            );
        }
    }

    async sync(appDomainId: string, deploymentId?: string): Promise<AppDomain> {
        const appDomain = await dataAccess.client.appDomain.findUniqueOrThrow({
            where: { id: appDomainId },
            include: appDomainContextInclude,
        });
        try {
            const [status, message, certificate] = await this.evaluate(appDomain, deploymentId);
            return await this.setStatus(appDomain, status, message, certificate);
        } catch (error) {
            // A resolver timeout says nothing about the App domain; keep its last status and retry later.
            if (error instanceof DomainDnsUnavailableError) throw error;
            if (!(error instanceof ServiceException))
                console.error(`[App domains] ${appDomain.hostname} sync failed.`, error);
            return await this.setStatus(
                appDomain,
                "ERROR",
                error instanceof ServiceException ? error.message : "Couldn't update this domain. Retrying.",
            );
        }
    }

    /** App domains change live, so they are read now, not from the Deployment's snapshot. */
    async applyForApp(deploymentId: string | undefined, { id: appId }: { id: string }) {
        const domains = await dataAccess.client.appDomain.findMany({ where: { appId }, select: { id: true } });
        for (const { id } of domains) {
            // One at a time: each sync reads DNS and may write Cloudflare records the next one reads.
            const appDomain = await this.sync(id, deploymentId);
            if (deploymentId && ["ERROR", "PENDING_DNS", "PENDING_VERIFICATION"].includes(appDomain.status)) {
                await dlog(deploymentId, `${appDomain.hostname}: ${appDomain.statusMessage}`);
            }
        }
    }

    async remove(appDomainId: string, source?: WriteSource): Promise<void> {
        const appDomain = await dataAccess.client.appDomain.findUniqueOrThrow({
            where: { id: appDomainId },
            include: { app: { select: { id: true, projectId: true, environment: { select: { computeId: true } } } } },
        });
        await appSourceOwnershipService.assertUnmanaged(dataAccess.client, appDomain.app.id, ["domains"], source);
        const { hostname, domainId } = appDomain;
        const others = await dataAccess.client.appDomain.count({
            where: { hostname, domainId, id: { not: appDomain.id } },
        });
        try {
            await dataAccess.client.appDomain.delete({ where: { id: appDomain.id } });
        } finally {
            this.invalidate(appDomain.app);
        }
        // The Servers drop its route from their proxy document now, rather than at their next poll.
        await signalCompute(appDomain.app.environment.computeId);
        if (domainId && others === 0) await cloudflareDomainService.sync(domainId);
    }

    /** Not-live App domains every minute, live ones every 15 minutes. */
    async reconcile(): Promise<void> {
        const domains = await dataAccess.client.appDomain.findMany({
            where: {
                app: { environment: { compute: { status: "READY" } } },
                OR: [
                    { status: { not: "ACTIVE" } },
                    { lastCheckedAt: null },
                    { lastCheckedAt: { lt: new Date(Date.now() - ACTIVE_RECHECK_INTERVAL_MS) } },
                ],
            },
            select: { id: true },
            orderBy: { lastCheckedAt: { sort: "asc", nulls: "first" } },
            take: 50,
        });
        for (const { id } of domains) {
            try {
                // One at a time: each sync reads DNS and may write Cloudflare records the next one reads.
                await this.sync(id);
            } catch (error) {
                console.warn("[App domains] Sync deferred", id, error instanceof Error ? error.message : error);
            }
        }
    }

    private async evaluate(appDomain: AppDomainContext, deploymentId?: string): Promise<Evaluation> {
        const { app } = appDomain;
        const { domain } = appDomain;
        if (domain && domain.status !== "VERIFIED")
            return ["PENDING_VERIFICATION", await this.verificationHint(appDomain, domain)];
        if (domain && appDomain.unverifiedIn) {
            const holder = await claimVerified({ ...appDomain, domainId: domain.id }, domain.organizationId);
            if (holder) return ["ERROR", heldMessage(appDomain.hostname, holder)];
        }
        if (!app.appPorts.some(({ port }) => port === appDomain.port)) {
            return ["ERROR", `App port ${appDomain.port} no longer exists. Edit this domain to pick another port.`];
        }
        const compute = app.environment.compute;
        const addresses = await entranceAddresses(compute.id);
        const dns = await this.lookUp(appDomain, addresses);
        // The Servers' proxy routes the App domain from its row: they take a change now rather than at their next poll.
        await signalCompute(compute.id);
        if (deploymentId) {
            await dlog(
                deploymentId,
                `Routing https://${appDomain.hostname}${appDomain.pathPrefix} to port ${appDomain.port}`,
            );
        }
        const certificate = await certificateService.statusFor(compute.id, appDomain.hostname);
        if (!certificate.ready) {
            const message = certificate.failedAt
                ? "Couldn't get an HTTPS certificate yet. Retrying."
                : "Getting an HTTPS certificate.";
            return ["ISSUING_CERTIFICATE", message, certificate];
        }
        return [...(await this.servingStatus(appDomain, addresses, dns)), certificate];
    }

    private async verificationHint(appDomain: AppDomainContext, domain: Domain) {
        const holder = await holderElsewhere(dataAccess.client, appDomain.hostname, domain.organizationId);
        if (holder) return heldMessage(appDomain.hostname, holder);
        return domain.cloudflareZoneId
            ? `Adding the records of ${domain.name} in Cloudflare.`
            : this.recordsToAdd(appDomain, domain);
    }

    /** Only a CNAME people add at their own DNS provider can be in place before public DNS shows it. */
    private lookUp(appDomain: AppDomainContext, addresses: string[]) {
        const expected =
            appDomain.domain && !appDomain.domain.cloudflareZoneId ? this.computeTarget(appDomain) : undefined;
        return resolveDnsTarget(appDomain.hostname, addresses, expected);
    }

    private async servingStatus(
        appDomain: AppDomainContext,
        addresses: string[],
        dns: DnsTarget,
    ): Promise<[AppDomainStatus, string | null]> {
        const { app } = appDomain;
        // The Compute's wildcard answers for every generated domain. It is published again when it went
        // missing, and when it lacks a Server that serves: one left out while it was down comes back.
        const lacksServer = addresses.some((address) => !dns.found.some(({ value }) => value === address));
        if (!appDomain.domainId && (!reachesCompute(dns.state) || (dns.state === "DIRECT" && lacksServer))) {
            await generatedDomainService.publishCompute(app.environment.compute.id);
        }
        if (!reachesCompute(dns.state)) return ["PENDING_DNS", this.dnsHint(appDomain, dns)];
        const insecureProxy = await this.insecureProxy(appDomain);
        if (insecureProxy) return ["ERROR", insecureProxy];
        if (app.desiredState === "STOPPED") return ["APP_STOPPED", APP_STOPPED];
        // A Start rolls out what was deployed: nothing waits for a deploy, and its acceptance, not its first ready
        // Replica, puts the domain live.
        if (["APP_STOPPED", "STARTING"].includes(appDomain.status) && (await this.isRollingOut(app.id)))
            return ["STARTING", APP_STARTING];
        if (await this.isDeployed(app.id)) return ["ACTIVE", null];
        return ["WAITING_FOR_DEPLOYMENT", NOT_SERVING];
    }

    /**
     * Only hostnames in a zone of the Organization's Cloudflare connection that Cloudflare's free edge certificate
     * covers: the domain and one label below. Every App domain of the hostname follows.
     */
    async setCloudflareProxied(appDomainId: string, proxied: boolean): Promise<void> {
        const appDomain = await dataAccess.client.appDomain.findUniqueOrThrow({
            where: { id: appDomainId },
            include: {
                domain: true,
                app: { select: { id: true, projectId: true, environment: { select: { computeId: true } } } },
            },
        });
        if (!appDomain.domain?.cloudflareZoneId) {
            throw new ServiceException("Only domains Fastploy manages in Cloudflare can use its proxy.");
        }
        if (proxied && !cloudflareCovers(appDomain.hostname, appDomain.domain.cloudflareZoneName)) {
            throw new ServiceException(
                `Cloudflare's free certificate covers ${appDomain.domain.cloudflareZoneName ?? appDomain.domain.name} and one level below it, not ${appDomain.hostname}.`,
            );
        }
        await dataAccess.client.appDomain.updateMany({
            where: { hostname: appDomain.hostname, domainId: appDomain.domainId },
            data: { cloudflareProxied: proxied },
        });
        this.invalidate(appDomain.app);
        await cloudflareDomainService.sync(appDomain.domain.id);
        // The proxy refuses a direct request to a hostname Cloudflare proxies a visitor: its Servers fetch the change.
        await signalCompute(appDomain.app.environment.computeId);
    }

    private async proxiedByDefault(hostname: string, domain: Domain | null): Promise<boolean> {
        if (!domain?.cloudflareZoneId || !cloudflareCovers(hostname, domain.cloudflareZoneName)) return false;
        // A hostname that other App domains already serve keeps their choice.
        const sibling = await dataAccess.client.appDomain.findFirst({
            where: { hostname, domainId: domain.id },
            select: { cloudflareProxied: true },
        });
        return sibling?.cloudflareProxied ?? true;
    }

    /** A new hostname is a new App domain. */
    private async assertEditable(appDomainId: string, appId: string, hostname: string) {
        const existing = await dataAccess.client.appDomain.findFirst({ where: { id: appDomainId, appId } });
        if (!existing) throw new ServiceException("Domain not found.");
        if (existing.hostname !== hostname) {
            throw new ServiceException("To change a domain, remove it and add a new one.");
        }
    }

    private dnsHint(appDomain: AppDomainContext, dns: DnsTarget) {
        if (!appDomain.domain) return "Publishing this domain.";
        if (appDomain.domain.cloudflareZoneId) {
            return `Adding this domain's records in Cloudflare.`;
        }
        if (dns.state === "PROPAGATING") {
            return "Record added. Waiting for public DNS.";
        }
        const record = trafficRecord(appDomain.hostname, appDomain.domain.name, this.computeTarget(appDomain));
        if (dns.state === "MISMATCH") {
            return `DNS shows ${describeDnsAnswers(dns.found)} for ${appDomain.hostname}, not your Servers. Change it to ${record} at your DNS provider.`;
        }
        return `Waiting for DNS records. Add ${record} at your DNS provider.`;
    }

    /**
     * Named at once: the domain's certificate record, a deeper hostname's own, and the traffic record unless DNS
     * already sends the hostname here.
     */
    private async recordsToAdd(appDomain: AppDomainContext, domain: Domain): Promise<string> {
        const delegation = await domainService.delegationTarget(domain);
        const target = this.computeTarget(appDomain);
        const deep = !coveredByDomainCertificate(appDomain.hostname, domain.name);
        // A Compute without a public address yet still gets its records named; the next step says what it lacks.
        const addresses = await entranceAddresses(appDomain.app.environment.compute.id).catch((): string[] => []);
        const traffic = await resolveDnsTarget(appDomain.hostname, addresses, target);
        const records = [
            `CNAME _acme-challenge.${domain.name} → ${delegation}`,
            ...(deep ? [`CNAME _acme-challenge.${appDomain.hostname} → ${delegation}`] : []),
            ...(reachesCompute(traffic.state) || traffic.state === "PROPAGATING"
                ? []
                : [trafficRecord(appDomain.hostname, domain.name, target)]),
        ];
        const these = records.length === 1 ? "this record" : "these records";
        return `Waiting for DNS records. Add ${these} at your DNS provider: ${records.join("; ")}.`;
    }

    private computeTarget(appDomain: AppDomainContext) {
        return generatedDomainService.computeTarget(appDomain.app.environment.compute.id);
    }

    /**
     * Cloudflare's SSL/TLS modes Off and Flexible reach the Servers over plain HTTP, which they redirect to
     * HTTPS, so a proxied hostname loops. Read only when the Cloudflare connection may read the zone's settings.
     */
    private async insecureProxy(appDomain: AppDomainContext): Promise<string | undefined> {
        const { domain } = appDomain;
        if (!appDomain.cloudflareProxied || !domain?.cloudflareZoneId) return undefined;
        if (!cloudflareCovers(appDomain.hostname, domain.cloudflareZoneName)) return undefined;
        const { mode } = await cloudflareDomainService.sslReading(domain);
        if (mode !== "off" && mode !== "flexible") return undefined;
        return cloudflareSslMessage(mode);
    }

    /** A domain sends all its hostnames to one Compute; an App domain on another Compute would never be reached. */
    private async onAppCompute(organizationId: string, domain: Domain, computeId: string): Promise<void> {
        if (domain.computeId === computeId) return;
        if (!domain.computeId) {
            await domainService.setCompute(organizationId, domain.id, computeId);
            return;
        }
        const current = await dataAccess.client.compute.findUnique({
            where: { id: domain.computeId },
            select: { name: true },
        });
        throw new ServiceException(
            `${domain.name} sends its App domains to ${current?.name ?? "another Compute"}, not to this App's Compute. Point it at this App's Compute on the Domains page, or use another domain.`,
        );
    }

    private async resolveDomain(organizationId: string, hostname: string, computeId: string): Promise<Domain | null> {
        if (generatedDomainService.isGenerated(hostname)) {
            generatedDomainService.assertAllowed(hostname, await generatedDomainService.computeDomain(computeId));
            if (await dataAccess.client.app.findUnique({ where: { publicDomain: hostname }, select: { id: true } }))
                throw new ServiceException(`${hostname} is a database's public address. Choose another name.`);
            return null;
        }
        const domain = await domainService.findCovering(organizationId, hostname);
        if (!domain) {
            const suggestion = getDomain(hostname, { allowPrivateDomains: true }) ?? hostname;
            throw new ServiceException(`Add ${suggestion} on the Domains page first.`);
        }
        return domain;
    }

    /** So the proxy has somewhere to send traffic. */
    private async isRollingOut(appId: string) {
        // An accepted rollout that has not finished serves already: its sync on acceptance puts the domain live.
        return (await dataAccess.client.rollout.count({ where: { appId, endedAt: null, acceptedAt: null } })) > 0;
    }

    private async isDeployed(appId: string) {
        const ready = await dataAccess.client.replica.count({
            where: { appId, role: "APP", desiredState: "RUN", ready: true },
        });
        return ready > 0;
    }

    /**
     * A sync that stopped before the certificate, or failed, keeps its expiry and failure: a failure Alert must not
     * resolve because the Domain lost its records or the App port went away.
     */
    private async setStatus(
        appDomain: AppDomainContext,
        status: AppDomainStatus,
        statusMessage: string | null,
        certificate?: CertificateStatus,
    ): Promise<AppDomain> {
        const certificateFields = certificate
            ? {
                  certificateExpiresAt: certificate.expiresAt,
                  certificateFailedAt: certificate.failedAt,
                  certificateError: certificate.error,
              }
            : {};
        try {
            return await dataAccess.client.appDomain.update({
                where: { id: appDomain.id },
                data: { status, statusMessage, lastCheckedAt: new Date(), ...certificateFields },
            });
        } finally {
            // An open App panel shows the new status as soon as it lands, instead of on the next reload.
            if (status !== appDomain.status || statusMessage !== appDomain.statusMessage)
                this.invalidate(appDomain.app);
        }
    }

    private invalidate(app: { id: string; projectId: string }) {
        liveChanges.publish({ topic: "app", id: app.id, projectId: app.projectId });
    }
}

/** As a person types it at their DNS provider. */
function trafficRecord(hostname: string, domainName: string, target: string) {
    if (hostname === domainName)
        return `CNAME ${hostname} → ${target} (at the root, as CNAME flattening or an ALIAS record)`;
    if (hostname.slice(0, -(domainName.length + 1)).includes(".")) return `CNAME ${hostname} → ${target}`;
    return `CNAME *.${domainName} → ${target} (or CNAME ${hostname} → the same)`;
}

/** HTTP needs TCP: the App's first TCP port, or `fallbackPort` for an App that lists no port. */
function firstTcpPort(app: { appPorts: { port: number; protocol: string }[] }, fallbackPort?: number) {
    return app.appPorts.length ? app.appPorts.find(({ protocol }) => protocol === "TCP")?.port : fallbackPort;
}

const appDomainService = new AppDomainService();
export default appDomainService;
