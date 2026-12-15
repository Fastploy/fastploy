import type { Domain } from "@prisma/client";
import { cloudflareCovers } from "@/shared/model/domain.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import type { CloudflareSslMode } from "../adapters/cloudflare-api.adapter";
import cloudflareApiAdapter, { CloudflareApiError } from "../adapters/cloudflare-api.adapter";
import {
    CloudflareDnsAdapter,
    CloudflareUnavailableException,
    type RecordType,
} from "../adapters/cloudflare-dns.adapter";
import { CloudflareGrantRevokedError } from "../adapters/cloudflare-oauth.adapter";
import dataAccess from "../adapters/db.client";
import { listedAddresses, NO_ENTRANCE_MESSAGE } from "../compute/entrance.utils";
import cloudflareConnectionService from "../connections/cloudflare-connection.service";
import { withSessionLock } from "../utils/pg-lock.utils";
import acmeDelegationService from "./acme-delegation.service";
import { coveredByDomainCertificate } from "./certificate-name.utils";
import { hostnameComputes, markVerified, servedByWildcard } from "./domain-name.utils";

type ManagedRecord = { type: "A" | "CNAME"; name: string; values: string[]; proxied: boolean };

type ManagedDomain = Domain & {
    appDomains: { hostname: string; cloudflareProxied: boolean; app: { environment: { computeId: string } } }[];
};

type SslReading = { mode: CloudflareSslMode | undefined; refused: boolean };

/**
 * A 401: a revoked grant or a token Cloudflare no longer accepts. A 403 can mean only a missing optional scope, and an
 * outage passes, so neither counts.
 */
function refusesConnection(error: unknown) {
    return (
        error instanceof CloudflareGrantRevokedError || (error instanceof CloudflareApiError && error.status === 401)
    );
}

/** How long a zone's SSL mode serves the Domains page. */
const SSL_READING_TTL_MS = 30_000;
/** Well inside Cloudflare's API rate limit. */
const CLOUDFLARE_CONCURRENCY = 4;

const CONFLICTS: Record<ManagedRecord["type"], RecordType[]> = { A: ["AAAA", "CNAME"], CNAME: ["A", "AAAA", "TXT"] };

/**
 * Fastploy writes their certificate delegation, the wildcard while the domain serves every subdomain, and each hostname
 * the wildcard does not serve, tags them with the domain, and keeps address records equal to the entrances of the
 * Compute each points at. Conflicting records at a managed name
 * are replaced, unless Fastploy wrote them for another domain.
 */
class CloudflareDomainService {
    private sslReadings = new Map<string, { key: string; expiresAt: number; reading: Promise<SslReading> }>();

    /** Returns whether it does. */
    async adopt(domain: Domain): Promise<boolean> {
        const found = await cloudflareConnectionService.zoneFor(domain.organizationId, domain.name).catch((error) => {
            console.warn("[Domains] Cloudflare zone lookup failed", domain.id, errorText(error));
            return undefined;
        });
        if (!found) return false;
        await dataAccess.client.domain.update({
            where: { id: domain.id },
            data: {
                cloudflareZoneId: found.zone.id,
                cloudflareZoneName: found.zone.name.toLowerCase(),
                cloudflareConnectionId: found.connectionId,
            },
        });
        await this.sync(domain.id);
        return true;
    }

    async adoptAll(organizationId: string): Promise<void> {
        const domains = await dataAccess.client.domain.findMany({ where: { organizationId, cloudflareZoneId: null } });
        await mapConcurrent(domains, CLOUDFLARE_CONCURRENCY, (domain) => this.adopt(domain));
    }

    /**
     * Writing records proves the Organization controls the zone, so a pending domain is verified at once. A Compute
     * without an entrance, and a failure, are kept as the domain's status message; one that usually passes, right after a sync that worked, is marked retrying,
     * and the page asks for nothing until the next sync fails too.
     */
    async sync(domainId: string): Promise<void> {
        // The API and the worker both sync: one at a time per domain, so neither deletes what the other just wrote.
        await withSessionLock(`fastploy:cloudflare-domain:${domainId}`, () => this.syncNow(domainId));
    }

    private async syncNow(domainId: string): Promise<void> {
        const domain = await dataAccess.client.domain.findUnique({
            where: { id: domainId },
            include: {
                appDomains: {
                    select: {
                        hostname: true,
                        cloudflareProxied: true,
                        app: { select: { environment: { select: { computeId: true } } } },
                    },
                },
            },
        });
        if (!domain?.cloudflareZoneId) return;
        try {
            const zone = await this.zone(domain);
            const { records, withoutEntrance } = await this.records({
                ...domain,
                cloudflareZoneName: await this.zoneName(domain),
            });
            await this.assertOwnNames(zone, domain, records);
            // Each record has its own name, so the records sync side by side.
            await mapConcurrent(records, CLOUDFLARE_CONCURRENCY, async (record) => {
                await zone.deleteRecords(record.name, CONFLICTS[record.type]);
                await zone.syncRecords(record.type, record.name, record.values, comment(domain), record.proxied);
            });
            await zone.deleteRecordsByComment(
                comment(domain),
                new Set(records.map(({ type, name }) => `${type} ${name}`)),
            );
            // Another Organization can hold the domain verified, and that message stays.
            if (domain.status !== "VERIFIED" && (await markVerified(domain)).status !== "VERIFIED") return;
            if (withoutEntrance.length > 0) await this.setMessage(domain.id, await noEntranceMessage(withoutEntrance));
            else if (domain.statusMessage) await this.setMessage(domain.id, null);
        } catch (error) {
            console.warn("[Domains] Cloudflare records not synced", domain.id, errorText(error));
            await this.setMessage(domain.id, failureMessage(error), passing(error) && !domain.statusMessage);
        }
    }

    /**
     * Who holds a zone's `_acme-challenge` before it is added: nobody, Fastploy for another domain (another
     * Organization's, whose records it never replaces), or someone else, whose records adding the zone replaces.
     */
    async challengeHolder(
        connectionId: string,
        zone: { id: string; name: string },
    ): Promise<"FASTPLOY" | "OTHER" | null> {
        const token = await cloudflareConnectionService.accessToken(connectionId);
        const dns = new CloudflareDnsAdapter(async () => ({
            zoneId: zone.id,
            zoneName: zone.name,
            token,
            ttlSeconds: DNS_TTL_SECONDS,
        }));
        const comments = await dns.commentsAt(`_acme-challenge.${zone.name}`);
        if (comments.some((other) => other.startsWith(COMMENT_PREFIX))) return "FASTPLOY";
        return comments.length > 0 ? "OTHER" : null;
    }

    /** The domains whose wildcard or hostnames point at the Compute. */
    async syncCompute(computeId: string): Promise<void> {
        const domains = await dataAccess.client.domain.findMany({
            where: { cloudflareZoneId: { not: null }, ...onCompute(computeId) },
            select: { id: true },
        });
        await this.syncAll(domains);
    }

    async detachCompute(computeId: string): Promise<void> {
        const domains = await dataAccess.client.domain.findMany({ where: onCompute(computeId), select: { id: true } });
        await dataAccess.client.domain.updateMany({ where: { computeId }, data: { computeId: null } });
        await this.syncAll(domains);
    }

    /** A domain's failure is kept as its status message. */
    private async syncAll(domains: { id: string }[]): Promise<void> {
        await mapConcurrent(domains, CLOUDFLARE_CONCURRENCY, ({ id }) => this.sync(id));
    }

    async release(domain: Domain): Promise<void> {
        if (!domain.cloudflareZoneId) return;
        await (await this.zone(domain)).deleteRecordsByComment(comment(domain));
    }

    /**
     * Undefined for an unmanaged domain or when it cannot be read, such as without the optional Zone Settings scope.
     * `refused` says Cloudflare refused the connection itself. Remembered for 30 seconds, until another zone or
     * connection asks or `forgetSslMode` or `forgetZoneSsl` drops it.
     */
    async sslReading(domain: Domain): Promise<SslReading> {
        const { cloudflareZoneId: zoneId, cloudflareConnectionId: connectionId } = domain;
        if (!zoneId || !connectionId) return { mode: undefined, refused: false };
        const key = `${connectionId}/${zoneId}`;
        const remembered = this.sslReadings.get(domain.id);
        if (remembered?.key === key && remembered.expiresAt > Date.now()) return remembered.reading;
        const reading = cloudflareConnectionService
            .accessToken(connectionId)
            .then((token) => cloudflareApiAdapter.sslMode(token, zoneId))
            .then((mode): SslReading => ({ mode, refused: false }))
            .catch((error: unknown): SslReading => ({ mode: undefined, refused: refusesConnection(error) }));
        this.sslReadings.set(domain.id, { key, expiresAt: Date.now() + SSL_READING_TTL_MS, reading });
        return reading;
    }

    forgetSslMode(domainId: string): void {
        this.sslReadings.delete(domainId);
    }

    /** Drops the reading of every domain in the zone, since they share its mode. */
    private forgetZoneSsl(zoneId: string): void {
        for (const [domainId, { key }] of this.sslReadings)
            if (key.endsWith(`/${zoneId}`)) this.sslReadings.delete(domainId);
    }

    /**
     * Sets the zone's SSL/TLS mode to Full (strict), which every proxied hostname of the zone then uses. A zone on
     * Automatic SSL/TLS ignores a mode set by hand, so it moves to custom first, as Cloudflare's documentation asks.
     */
    async setStrictSsl(domain: Domain): Promise<void> {
        const { cloudflareZoneId: zoneId, cloudflareConnectionId: connectionId } = domain;
        if (!zoneId || !connectionId)
            throw new ServiceException("Fastploy does not manage this domain's records in Cloudflare.");
        const token = await cloudflareConnectionService.scopedToken(connectionId, "zone-settings.write");
        try {
            // A zone whose setting cannot be read has none to move; setting the mode then answers for itself.
            const automatic = await cloudflareApiAdapter.sslAutomaticMode(token, zoneId).catch(() => undefined);
            if (automatic === "auto") await cloudflareApiAdapter.setSslAutomaticMode(token, zoneId, "custom");
            await cloudflareApiAdapter.setSslMode(token, zoneId, "strict");
        } finally {
            this.forgetZoneSsl(zoneId);
        }
    }

    /**
     * A proxied hostname gets its own record, which answers before the wildcard. Deeper names also need their own
     * delegation because the domain's certificate does not cover them. A name whose Compute has no entrance keeps only
     * its delegation, so visitors stop reaching the Servers the Compute had, which may since serve someone else.
     */
    private async records(domain: ManagedDomain): Promise<{ records: ManagedRecord[]; withoutEntrance: string[] }> {
        const target = acmeDelegationService.target(await acmeDelegationService.forDomain(domain));
        const challenge = (name: string): ManagedRecord => ({
            type: "CNAME",
            name: `_acme-challenge.${name}`,
            values: [target],
            proxied: false,
        });
        const records = [challenge(domain.name)];
        const entrances = new Map<string, Promise<string[]>>();
        const withoutEntrance = new Set<string>();
        const address = async (name: string, computeId: string, proxied: boolean) => {
            if (!entrances.has(computeId)) entrances.set(computeId, listedAddresses(computeId));
            const values = (await entrances.get(computeId)) ?? [];
            if (values.length === 0) withoutEntrance.add(computeId);
            else records.push({ type: "A", name, values, proxied });
        };
        if (domain.computeId) await address(`*.${domain.name}`, domain.computeId, false);
        const proxied = new Set(
            domain.appDomains.filter((appDomain) => appDomain.cloudflareProxied).map((appDomain) => appDomain.hostname),
        );
        for (const [hostname, computeId] of hostnameComputes(domain.appDomains)) {
            const throughCloudflare = proxied.has(hostname) && cloudflareCovers(hostname, domain.cloudflareZoneName);
            if (throughCloudflare || !servedByWildcard(domain, hostname, computeId))
                await address(hostname, computeId, throughCloudflare);
            if (!coveredByDomainCertificate(hostname, domain.name)) records.push(challenge(hostname));
        }
        return { records, withoutEntrance: [...withoutEntrance] };
    }

    /**
     * Replacing records Fastploy wrote for another domain, such as the same domain in another Organization, would take
     * its traffic and certificates, and the two would overwrite each other on every sync.
     */
    private async assertOwnNames(zone: CloudflareDnsAdapter, domain: Domain, records: ManagedRecord[]) {
        await mapConcurrent(
            [...new Set(records.map((record) => record.name))],
            CLOUDFLARE_CONCURRENCY,
            async (name) => {
                const comments = await zone.commentsAt(name);
                if (comments.some((other) => other.startsWith(COMMENT_PREFIX) && other !== comment(domain)))
                    throw new ServiceException(
                        `${name} holds records Fastploy manages for another Organization. Remove the domain there, or delete those records in Cloudflare.`,
                    );
            },
        );
    }

    /** A domain without a stored zone name looks it up once, by the zone's ID. */
    private async zoneName(domain: Domain): Promise<string> {
        if (domain.cloudflareZoneName) return domain.cloudflareZoneName;
        const token = await cloudflareConnectionService.accessToken(domain.cloudflareConnectionId as string);
        const cloudflareZoneName = await cloudflareApiAdapter.zoneName(token, domain.cloudflareZoneId as string);
        await dataAccess.client.domain.update({ where: { id: domain.id }, data: { cloudflareZoneName } });
        return cloudflareZoneName;
    }

    private async zone(domain: Domain) {
        if (!domain.cloudflareConnectionId)
            throw new ServiceException("Connect Cloudflare again to manage this domain.");
        const token = await cloudflareConnectionService.accessToken(domain.cloudflareConnectionId);
        const zoneId = domain.cloudflareZoneId as string;
        // DNS-only with a 60-second TTL as in the platform zone, so an entrance change reaches every zone within one
        // wait.
        return new CloudflareDnsAdapter(async () => ({
            zoneId,
            zoneName: domain.name,
            token,
            ttlSeconds: DNS_TTL_SECONDS,
        }));
    }

    private async setMessage(domainId: string, statusMessage: string | null, cloudflareRetrying = false) {
        await dataAccess.client.domain.update({ where: { id: domainId }, data: { statusMessage, cloudflareRetrying } });
    }
}

const COMMENT_PREFIX = "Fastploy Domain ";

/** Names the Compute, so a domain whose other names reach healthy Computes says which ones wait. */
async function noEntranceMessage(computeIds: string[]): Promise<string> {
    const computes = await dataAccess.client.compute.findMany({
        where: { id: { in: computeIds } },
        select: { name: true },
        orderBy: { name: "asc" },
    });
    if (computes.length === 0) return NO_ENTRANCE_MESSAGE;
    const names = computes.map(({ name }) => name).join(", ");
    return `No Server of the Compute ${names} serves web traffic yet, so the names on it have no address records. A Server with the Web traffic role does once it answers on ports 80 and 443 from the internet.`;
}

function onCompute(computeId: string) {
    return { OR: [{ computeId }, { appDomains: { some: { app: { environment: { computeId } } } } }] };
}
const DNS_TTL_SECONDS = 60;

function comment(domain: { id: string }) {
    return `${COMMENT_PREFIX}${domain.id}`;
}

function passing(error: unknown) {
    return error instanceof CloudflareUnavailableException || !(error instanceof ServiceException);
}

/** Cloudflare's own words go after a line break, which the Domains page folds into Technical details. */
function failureMessage(error: unknown) {
    if (passing(error))
        return `Cloudflare could not take the update just now. The records already there stay as they are, and Fastploy tries again within 15 minutes.\n${errorText(error)}`;
    return `Couldn't update the records in Cloudflare. ${(error as Error).message}`;
}

function errorText(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

const cloudflareDomainService = new CloudflareDomainService();
export default cloudflareDomainService;
