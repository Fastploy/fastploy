import { randomBytes } from "node:crypto";
import { type Domain, Prisma } from "@prisma/client";
import { getDomain } from "tldts";
import { type DomainDnsRecord, domainCreateZodModel } from "@/shared/model/domain.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import domainDns from "../adapters/domain-dns.adapter";
import computeService from "../compute/compute.service";
import { listedAddresses } from "../compute/entrance.utils";
import { signalCompute } from "../compute/security-policy.service";
import { liveChanges } from "../utils/live-changes.utils";
import acmeDelegationService from "./acme-delegation.service";
import { coveredByDomainCertificate } from "./certificate-name.utils";
import cloudflareDomainService from "./cloudflare-domain.service";
import { type DnsTarget, resolveDnsTarget } from "./dns-target.utils";
import {
    heldElsewhereMessage,
    hostnameComputes,
    markVerified,
    parentNames,
    servedByWildcard,
    withinPlatformDomain,
} from "./domain-name.utils";
import generatedDomainService from "./generated-domain.service";

const PENDING_CHECK_INTERVAL_MS = 60_000;
const RECORDS_INTERVAL_MS = 15 * 60_000;
/** Domains or Computes one reconciliation checks at once; each check asks DNS or Cloudflare. */
const VERIFY_CONCURRENCY = 4;
/** The page refreshes every 15 seconds while a domain is pending. */
const DNS_READING_TTL_MS = 30_000;

type HostnameOnCompute = { hostname: string; app: { environment: { computeId: string } } };
type DomainWithHostnames = Domain & { appDomains: HostnameOnCompute[] };

const listedInclude = {
    // Why Fastploy can't write the domain's records through its Cloudflare connection, if it can't, and what its
    // grant allows.
    cloudflareConnection: { select: { lastError: true, scopes: true } },
    // A deleted App's hostnames leave with its deletion's start, as its routes do.
    appDomains: {
        where: { app: { deletionStatus: null } },
        orderBy: [{ hostname: "asc" }, { pathPrefix: "asc" }],
        select: {
            id: true,
            hostname: true,
            pathPrefix: true,
            status: true,
            statusMessage: true,
            cloudflareProxied: true,
            app: {
                select: {
                    id: true,
                    name: true,
                    projectId: true,
                    environmentId: true,
                    environment: { select: { computeId: true } },
                },
            },
        },
    },
} satisfies Prisma.DomainInclude;

/**
 * `_acme-challenge.<domain>` delegates certificate challenges to Fastploy, which also proves ownership. Each hostname
 * an App uses goes to that App's Compute through a record of its own; with "Serve every subdomain" on, `*.<domain>`
 * sends every hostname below it to the domain's Compute instead. Certificates come from the DNS challenge, so a proxy
 * can stay on from the start.
 */
class DomainService {
    private recordsKeptAt = 0;
    private readings = new Map<string, { key: string; expiresAt: number; records: Promise<DomainDnsRecord[]> }>();

    async list(organizationId: string) {
        return dataAccess.client.domain.findMany({
            where: { organizationId },
            orderBy: { name: "asc" },
            include: listedInclude,
        });
    }

    /** Only its name: the Compute is the one of each App that uses a hostname below it. */
    async add(organizationId: string, rawName: string): Promise<Domain> {
        const { name } = domainCreateZodModel.parse({ name: rawName });
        const registrable = getDomain(name, { allowPrivateDomains: true });
        if (!registrable || !name.endsWith(registrable)) {
            throw new ServiceException("Enter a domain you can register, like example.com.");
        }
        const platformDomain = generatedDomainService.platformDomain();
        if (withinPlatformDomain(name, platformDomain)) {
            throw new ServiceException(
                `${platformDomain} domains are generated. Generate one in the App's Networking settings.`,
            );
        }
        let domain: Domain;
        try {
            domain = await dataAccess.client.domain.create({ data: { organizationId, name } });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
                throw new ServiceException(`${name} is already in this Organization.`);
            }
            throw error;
        }
        // A zone in the Organization's Cloudflare connection gets its records written for it.
        await cloudflareDomainService.adopt(domain);
        liveChanges.publish({ topic: "domain", id: domain.id, organizationId });
        return dataAccess.client.domain.findUniqueOrThrow({ where: { id: domain.id } });
    }

    /** The registrable domain above a hostname no added domain covers yet, such as example.com for www.example.com. */
    async addFor(organizationId: string, hostname: string): Promise<Domain> {
        return this.add(organizationId, getDomain(hostname, { allowPrivateDomains: true }) ?? hostname);
    }

    /**
     * "Serve every subdomain": `*.<domain>` goes to the Compute, or with none, only the hostnames Apps use are served,
     * each through its own record. Hostnames on another Compute keep their own records either way.
     */
    async serveEverySubdomain(organizationId: string, domainId: string, computeId: string | null): Promise<Domain> {
        const domain = await this.get(organizationId, domainId);
        if (computeId) await computeService.requireForOrganization(organizationId, computeId);
        const updated = await dataAccess.client.domain.update({ where: { id: domain.id }, data: { computeId } });
        if (updated.cloudflareZoneId) await cloudflareDomainService.sync(updated.id);
        else await this.publishTarget(computeId);
        return updated;
    }

    async delegationTarget(domain: { id: string; organizationId: string }): Promise<string> {
        return acmeDelegationService.target(await acmeDelegationService.forDomain(domain));
    }

    /**
     * A managed Cloudflare domain lists its A records; any other lists CNAMEs to the Compute's target, which follows
     * the Servers on its own. Readings are remembered for 30 seconds so a page with many domains does not query DNS on
     * every render; another Compute, hostname set or `verify` reads again.
     */
    async dnsRecords(domain: DomainWithHostnames): Promise<DomainDnsRecord[]> {
        const key = JSON.stringify([
            domain.name,
            domain.computeId,
            domain.cloudflareZoneId,
            [...hostnameComputes(domain.appDomains)],
        ]);
        const remembered = this.readings.get(domain.id);
        if (remembered?.key === key && remembered.expiresAt > Date.now()) return remembered.records;
        const records = this.readDnsRecords(domain);
        const reading = { key, expiresAt: Date.now() + DNS_READING_TTL_MS, records };
        this.readings.set(domain.id, reading);
        // A failed reading is not kept: the next render tries again.
        records.catch(() => {
            if (this.readings.get(domain.id) === reading) this.readings.delete(domain.id);
        });
        return records;
    }

    forgetDnsRecords(domainId: string): void {
        this.readings.delete(domainId);
        cloudflareDomainService.forgetSslMode(domainId);
    }

    /**
     * The records one App domain needs: the domain's certificate record until the domain is verified, the hostname's
     * own record or the wildcard that serves it, and a deeper hostname's certificate record.
     */
    async recordsFor(organizationId: string, domainId: string, hostname: string): Promise<DomainDnsRecord[]> {
        const domain = await dataAccess.client.domain.findFirstOrThrow({
            where: { id: domainId, organizationId },
            include: listedInclude,
        });
        const wanted = new Set([hostname, `_acme-challenge.${hostname}`, `*.${domain.name}`]);
        if (domain.status !== "VERIFIED") wanted.add(`_acme-challenge.${domain.name}`);
        const computeId = hostnameComputes(domain.appDomains).get(hostname);
        if (!computeId || !servedByWildcard(domain, hostname, computeId)) wanted.delete(`*.${domain.name}`);
        return (await this.dnsRecords(domain)).filter(({ name }) => wanted.has(name));
    }

    private async readDnsRecords(domain: DomainWithHostnames): Promise<DomainDnsRecord[]> {
        const target = await this.delegationTarget(domain);
        // Read the record rather than trusting the domain's status: certificates renew from it, so a
        // domain that was verified some other way still has to have it.
        const certificate = await this.delegationRecord(`_acme-challenge.${domain.name}`, target);
        const hostnames = hostnameComputes(domain.appDomains);
        // A hostname more than one label below the domain sits outside the domain's certificate, so it
        // delegates its own challenge name to the same target.
        const deep = await Promise.all(
            [...hostnames.keys()]
                .filter((hostname) => !coveredByDomainCertificate(hostname, domain.name))
                .map((hostname) => this.delegationRecord(`_acme-challenge.${hostname}`, target)),
        );
        const traffic = [
            ...(domain.computeId ? [[`*.${domain.name}`, domain.computeId] as const] : []),
            ...[...hostnames].filter(([hostname, computeId]) => !servedByWildcard(domain, hostname, computeId)),
        ];
        // A CNAME to the Compute target is right before the Compute has an entrance. A managed zone lists no address
        // for a Compute without one, and the domain's message names that Compute; the other Computes' records stay.
        const addresses = new Map<string, Promise<string[]>>();
        const addressesOf = (computeId: string) => {
            if (!addresses.has(computeId)) addresses.set(computeId, listedAddresses(computeId));
            return addresses.get(computeId) as Promise<string[]>;
        };
        const records = await Promise.all(
            traffic.map(async ([name, computeId]) =>
                this.trafficRecords(domain, computeId, name, await addressesOf(computeId)),
            ),
        );
        return [certificate, ...records.flat(), ...deep];
    }

    private async trafficRecords(
        domain: Domain,
        computeId: string,
        name: string,
        addresses: string[],
    ): Promise<DomainDnsRecord[]> {
        // Any label below the domain answers through the wildcard; a fresh one skips resolver caches.
        const probe = name.startsWith("*.") ? `fastploy-${randomBytes(4).toString("hex")}.${domain.name}` : name;
        const target = generatedDomainService.computeTarget(computeId);
        // Fastploy writes a managed zone's records itself, so only a CNAME people add can be waiting to show.
        const resolved = await resolveDnsTarget(probe, addresses, domain.cloudflareZoneId ? undefined : target);
        if (domain.cloudflareZoneId) {
            return addresses.map((value) => ({
                purpose: "TRAFFIC",
                type: "A",
                name,
                value,
                state: addressState(resolved, value),
                found: resolved.found,
            }));
        }
        return [
            {
                purpose: "TRAFFIC",
                type: "CNAME",
                name,
                value: target,
                state: resolved.state === "DIRECT" ? "FOUND" : resolved.state,
                found: resolved.found,
            },
        ];
    }

    /** One only the domain's own nameservers show yet is on its way. */
    private async delegationRecord(name: string, target: string): Promise<DomainDnsRecord> {
        const found = await domainDns.cnames(name).catch((): string[] => []);
        const record = { purpose: "CERTIFICATE", type: "CNAME", name, value: target } as const;
        const answers = found.map((value) => ({ type: "CNAME" as const, value }));
        if (found.includes(target)) return { ...record, state: "FOUND", found: answers };
        if ((await domainDns.authoritativeCnames(name))?.includes(target))
            return { ...record, state: "PROPAGATING", found: answers };
        return { ...record, state: found.length > 0 ? "MISMATCH" : "MISSING", found: answers };
    }

    /**
     * Only the organization can point it at the label Fastploy generated, which proves control. In a managed Cloudflare
     * zone, writing the records proves the same, so checking there writes them again. Verification lasts until another
     * Organization proves the same domain and this one's record is gone.
     */
    async verify(organizationId: string, domainId: string): Promise<Domain> {
        try {
            return await this.check(organizationId, domainId);
        } finally {
            liveChanges.publish({ topic: "domain", id: domainId, organizationId });
        }
    }

    private async check(organizationId: string, domainId: string): Promise<Domain> {
        const domain = await this.get(organizationId, domainId);
        this.forgetDnsRecords(domain.id);
        if (domain.status === "VERIFIED") return domain;
        const checked = await this.prove(domain);
        if (checked.status === "VERIFIED" || !(await this.takeOver(checked))) return checked;
        return this.prove(checked);
    }

    private async prove(domain: Domain): Promise<Domain> {
        if (domain.cloudflareZoneId) {
            await cloudflareDomainService.sync(domain.id);
            return this.get(domain.organizationId, domain.id);
        }
        if (await this.isProven(domain)) return markVerified(domain);
        return dataAccess.client.domain.update({
            where: { id: domain.id },
            data: {
                lastCheckedAt: new Date(),
                statusMessage: (await this.holderOf(domain))
                    ? heldElsewhereMessage(domain.name)
                    : "Certificate record not found yet. We'll keep checking.",
            },
        });
    }

    /** The domain's own nameservers prove control as well as public DNS, and they show a new record at once. */
    private async isProven(domain: Domain): Promise<boolean> {
        const target = await this.delegationTarget(domain);
        const name = `_acme-challenge.${domain.name}`;
        return (
            (await domainDns.cnames(name)).includes(target) ||
            Boolean((await domainDns.authoritativeCnames(name))?.includes(target))
        );
    }

    private holderOf({ id, name }: Domain) {
        return dataAccess.client.domain.findFirst({ where: { name, status: "VERIFIED", id: { not: id } } });
    }

    /**
     * A domain that changed hands: DNS holds this Organization's record and no longer the one that proved it for the
     * other, whose App domains then stop. DNS that doesn't answer takes nothing away.
     */
    private async takeOver(domain: Domain): Promise<boolean> {
        const holder = await this.holderOf(domain);
        if (!holder || !(await this.isProven(domain)) || (await this.isProven(holder))) return false;
        await dataAccess.client.$transaction(async (tx) => {
            await tx.domain.update({
                where: { id: holder.id },
                data: { status: "PENDING", verifiedAt: null, statusMessage: heldElsewhereMessage(holder.name) },
            });
            // Checked again within the minute, when each says who uses its hostname.
            await tx.appDomain.updateMany({
                where: { domainId: holder.id },
                data: {
                    unverifiedIn: holder.organizationId,
                    status: "PENDING_VERIFICATION",
                    statusMessage: heldElsewhereMessage(holder.name),
                    lastCheckedAt: null,
                },
            });
        });
        this.forgetDnsRecords(holder.id);
        liveChanges.publish({ topic: "domain", id: holder.id, organizationId: holder.organizationId });
        // Every Compute that served the holder's names drops them: the wildcard's and each App domain's.
        const appDomains = await dataAccess.client.appDomain.findMany({
            where: { domainId: holder.id },
            select: { app: { select: { environment: { select: { computeId: true } } } } },
        });
        const computeIds = new Set(appDomains.map(({ app }) => app.environment.computeId));
        if (holder.computeId) computeIds.add(holder.computeId);
        await Promise.all([...computeIds].map((computeId) => signalCompute(computeId)));
        return true;
    }

    async remove(organizationId: string, domainId: string): Promise<void> {
        const domain = await this.get(organizationId, domainId);
        const domains = await dataAccess.client.appDomain.count({ where: { domainId: domain.id } });
        if (domains > 0) {
            throw new ServiceException(
                `${domain.name} still has ${domains} App domain${domains === 1 ? "" : "s"}. Remove them from their Apps first.`,
            );
        }
        await cloudflareDomainService
            .release(domain)
            .catch((error) => console.warn("[Domains] Cloudflare records not removed", domain.id, error));
        const delegation = await dataAccess.client.acmeDelegation.findUnique({ where: { domainId: domain.id } });
        if (delegation) {
            await acmeDelegationService
                .clear(delegation)
                .catch((error) => console.warn("[Domains] Challenge records not removed", domain.id, error));
        }
        await dataAccess.client.domain.delete({ where: { id: domain.id } });
        this.forgetDnsRecords(domain.id);
        liveChanges.publish({ topic: "domain", id: domain.id, organizationId });
    }

    /** Verified or not. */
    async findCovering(organizationId: string, hostname: string): Promise<Domain | undefined> {
        const domains = await dataAccess.client.domain.findMany({
            where: { organizationId, name: { in: parentNames(hostname) } },
        });
        return domains.sort((a, b) => b.name.length - a.name.length)[0];
    }

    /** Pending domains once a minute; every 15 minutes the records Fastploy owns are written again. */
    async reconcile(): Promise<void> {
        if (Date.now() - this.recordsKeptAt > RECORDS_INTERVAL_MS) {
            this.recordsKeptAt = Date.now();
            await this.keepRecords();
        }
        const pending = await dataAccess.client.domain.findMany({
            where: {
                status: "PENDING",
                OR: [
                    { lastCheckedAt: null },
                    { lastCheckedAt: { lt: new Date(Date.now() - PENDING_CHECK_INTERVAL_MS) } },
                ],
            },
            orderBy: { lastCheckedAt: { sort: "asc", nulls: "first" } },
            take: 50,
        });
        await mapConcurrent(pending, VERIFY_CONCURRENCY, (domain) =>
            this.verify(domain.organizationId, domain.id).catch((error) =>
                console.warn(
                    "[Domains] Verification deferred",
                    domain.id,
                    error instanceof Error ? error.message : error,
                ),
            ),
        );
    }

    private async keepRecords(): Promise<void> {
        const domains = await dataAccess.client.domain.findMany({
            select: {
                id: true,
                computeId: true,
                cloudflareZoneId: true,
                appDomains: { select: { app: { select: { environment: { select: { computeId: true } } } } } },
            },
        });
        await mapConcurrent(
            domains.filter(({ cloudflareZoneId }) => cloudflareZoneId),
            VERIFY_CONCURRENCY,
            (domain) => cloudflareDomainService.sync(domain.id),
        );
        // Records people keep by hand point at Compute targets, which must stay published.
        const targets = new Set(
            domains
                .filter(({ cloudflareZoneId }) => !cloudflareZoneId)
                .flatMap(({ computeId, appDomains }) => [
                    computeId,
                    ...appDomains.map(({ app }) => app.environment.computeId),
                ]),
        );
        await mapConcurrent([...targets], VERIFY_CONCURRENCY, (computeId) => this.publishTarget(computeId));
    }

    /** A failure waits for the next reconciliation. */
    private async publishTarget(computeId: string | null): Promise<void> {
        if (!computeId) return;
        await generatedDomainService
            .publishComputeTarget(computeId)
            .catch((error) =>
                console.warn(
                    "[Domains] Compute target not published",
                    computeId,
                    error instanceof Error ? error.message : error,
                ),
            );
    }

    private async get(organizationId: string, domainId: string): Promise<Domain> {
        const domain = await dataAccess.client.domain.findFirst({ where: { id: domainId, organizationId } });
        if (!domain) throw new ServiceException("Domain not found.");
        return domain;
    }
}

/** A direct wildcard shows which Server addresses it already lists; a proxied or wrong one applies to all. */
function addressState(traffic: DnsTarget, address: string): DomainDnsRecord["state"] {
    if (traffic.state !== "DIRECT") return traffic.state;
    return traffic.found.some(({ value }) => value === address) ? "FOUND" : "MISSING";
}

const domainService = new DomainService();
export default domainService;
