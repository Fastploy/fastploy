import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { formatNumber } from "@/shared/format/number";
import { ServiceException } from "@/shared/model/service.exception.model";
import {
    BLOCKED_ADDRESS_EXPIRY_MS,
    BLOCKED_ADDRESSES_SOURCE,
    BLOCKED_TRAFFIC_RETENTION_DAYS,
    type BlockedAddressFormModel,
    blockedAddressFormZodModel,
    blockedCountriesZodModel,
    MAX_BLOCKED_ADDRESSES,
    MAX_BLOCKED_COUNTRY_RANGES,
    type TrafficBlockingView,
} from "@/shared/model/traffic-blocking.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { controlPlaneAddress, currentCloudflareRanges } from "../utils/cloudflare-ips.utils";
import ipCountryService from "./ip-country.service";
import { signalNodeWork } from "./node-work-signal.utils";
import { agentSupportsBlocking } from "./security-agent.utils";
import {
    cloudflareOnlyImpact,
    isAddressBlocked,
    normalizeBlockedAddress,
    PRIVATE_RANGES,
} from "./traffic-blocking.utils";

export type DesiredBlocking = {
    addresses: string[];
    countries: string[];
    countryRangesHash: string;
    exempt: string[];
};

const DAY_MS = 24 * 60 * 60_000;
const ACTIVITY_DAYS = 30;

const activeAddresses = (computeId: string, now: Date) =>
    dataAccess.client.computeBlockedAddress.findMany({
        where: { computeId, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        select: { id: true, address: true, note: true, expiresAt: true },
        orderBy: { createdAt: "asc" },
    });

const gzippedRanges = globalThis as unknown as { fastployGzippedRanges?: { hash: string; body: Buffer } };

/**
 * The firewalls drop direct visitors; the proxy refuses the ones Cloudflare forwards, by the address and country
 * Cloudflare reports.
 */
class TrafficBlockingService {
    async settings(computeId: string) {
        const row = await dataAccess.client.computeTrafficBlocking.findUnique({
            where: { computeId },
            select: { countries: true, cloudflareOnly: true },
        });
        return row ?? { countries: [], cloudflareOnly: false };
    }

    async setCountries(computeId: string, input: string[]) {
        const countries = [...new Set(blockedCountriesZodModel.parse(input))].sort();
        if (countries.length > 0) {
            const data = await this.countryData();
            const unknown = countries.filter((country) => !data.countries.has(country));
            if (unknown.length > 0) throw new ServiceException(`DB-IP has no addresses for ${unknown.join(", ")}.`);
            const ranges = countries.reduce(
                (total, country) => total + (data.countries.get(country)?.split("\n").length ?? 0),
                0,
            );
            if (ranges > MAX_BLOCKED_COUNTRY_RANGES) {
                throw new ServiceException(
                    `These countries have ${formatNumber(ranges)} address ranges; a Compute can block up to ${formatNumber(MAX_BLOCKED_COUNTRY_RANGES)}. Choose fewer countries.`,
                );
            }
        }
        await dataAccess.client.computeTrafficBlocking.upsert({
            where: { computeId },
            create: { computeId, countries },
            update: { countries },
        });
        await this.changed(computeId);
    }

    /**
     * Needs `confirmed`: unproxied hostnames stop answering, and so do generated domains, which Cloudflare never
     * proxies.
     */
    async setCloudflareOnly(computeId: string, enabled: boolean, confirmed: boolean) {
        if (enabled && !confirmed) {
            const impact = await this.cloudflareOnlyImpact(computeId);
            if (impact.generatedDomains.length > 0 || impact.unproxiedHostnames.length > 0) {
                throw new ServiceException("Some domains are not proxied by Cloudflare. Confirm to turn this on.");
            }
        }
        await dataAccess.client.computeTrafficBlocking.upsert({
            where: { computeId },
            create: { computeId, cloudflareOnly: enabled },
            update: { cloudflareOnly: enabled },
        });
        await signalServers(computeId);
    }

    async addAddress(computeId: string, input: BlockedAddressFormModel, now = new Date()) {
        const form = blockedAddressFormZodModel.parse(input);
        const normalized = normalizeBlockedAddress(form.address);
        if ("error" in normalized) throw new ServiceException(normalized.error);
        const existing = await activeAddresses(computeId, now);
        if (existing.length >= MAX_BLOCKED_ADDRESSES) {
            throw new ServiceException(`A Compute can block up to ${MAX_BLOCKED_ADDRESSES} addresses.`);
        }
        const expiry = BLOCKED_ADDRESS_EXPIRY_MS[form.expiry];
        const values = { note: form.note ?? "", expiresAt: expiry === null ? null : new Date(now.getTime() + expiry) };
        if (existing.some(({ address }) => address === normalized.address)) {
            throw new ServiceException(`${normalized.address} is already blocked.`);
        }
        // An expired block of the same address is replaced.
        await dataAccess.client.computeBlockedAddress.upsert({
            where: { computeId_address: { computeId, address: normalized.address } },
            create: { computeId, address: normalized.address, ...values },
            update: { ...values, createdAt: now },
        });
        await this.changed(computeId);
        return normalized.address;
    }

    async removeAddress(computeId: string, id: string) {
        const blocked = await dataAccess.client.computeBlockedAddress.findFirst({
            where: { id, computeId },
            select: { address: true },
        });
        if (!blocked) throw new ServiceException("Blocked address not found.");
        await dataAccess.client.computeBlockedAddress.deleteMany({ where: { id, computeId } });
        await this.changed(computeId);
        return blocked.address;
    }

    /** Null is anyone; with "only Cloudflare", Cloudflare's edge, the Compute's own Servers and Fastploy. */
    async desiredFor(computeId: string, now = new Date()) {
        const [settings, addresses, nodes, datasetSha] = await Promise.all([
            this.settings(computeId),
            activeAddresses(computeId, now),
            dataAccess.client.computeNode.findMany({
                where: { computeId },
                select: { observedPublicIpv4: true, entranceAddress: true, privateIp: true },
            }),
            ipCountryService.currentSha256(),
        ]);
        const cloudflare = currentCloudflareRanges();
        const fastploy = controlPlaneAddress();
        const own = [
            ...nodes.flatMap(({ observedPublicIpv4, entranceAddress, privateIp }) => [
                observedPublicIpv4,
                entranceAddress,
                privateIp,
            ]),
            fastploy,
        ].filter((address): address is string => !!address);
        const edge = [...cloudflare.ipv4, ...cloudflare.ipv6];
        // Sorted, so the firewall revision changes only when what it holds does: the database returns Servers in any
        // order.
        const sorted = (values: string[]) => [...new Set(values)].sort();
        const blocking: DesiredBlocking = {
            addresses: sorted(addresses.map(({ address }) => address)),
            countries: sorted(settings.countries),
            countryRangesHash: countryRangesHash(datasetSha, settings.countries),
            exempt: sorted([...own, ...edge, ...PRIVATE_RANGES]),
        };
        return { blocking, webSources: settings.cloudflareOnly ? sorted([...edge, ...own]) : null };
    }

    /** Undefined for another hash, which the Agent then asks for again. */
    async countryRangesFor(computeId: string, hash: string): Promise<Buffer | undefined> {
        const [{ countries }, data] = await Promise.all([this.settings(computeId), ipCountryService.ranges()]);
        if (!data || countryRangesHash(data.sha256, countries) !== hash) return undefined;
        if (gzippedRanges.fastployGzippedRanges?.hash === hash) return gzippedRanges.fastployGzippedRanges.body;
        const ranges = Object.fromEntries(
            countries.map((country) => [country, data.countries.get(country)?.split("\n") ?? []]),
        );
        const body = gzipSync(JSON.stringify({ hash, ranges }));
        gzippedRanges.fastployGzippedRanges = { hash, body };
        return body;
    }

    async recordDrops(computeId: string, drops: Record<string, number> | undefined, now = new Date()) {
        const entries = Object.entries(drops ?? {}).filter(
            ([source, packets]) =>
                (source === BLOCKED_ADDRESSES_SOURCE || /^[A-Z]{2}$/.test(source)) &&
                Number.isSafeInteger(packets) &&
                packets > 0,
        );
        if (entries.length === 0) return;
        const day = new Date(now.toISOString().slice(0, 10));
        await dataAccess.client.$transaction(
            entries.map(([source, packets]) =>
                dataAccess.client.computeBlockedTrafficDay.upsert({
                    where: { computeId_day_source: { computeId, day, source } },
                    create: { computeId, day, source, packets: BigInt(packets) },
                    update: { packets: { increment: BigInt(packets) } },
                }),
            ),
        );
    }

    /**
     * Wakes every blocking Compute's Servers, so they render the blocks again with current Cloudflare ranges and
     * without expired addresses.
     */
    async reconcile(now = new Date()) {
        const computes = await dataAccess.client.compute.findMany({
            where: {
                status: "READY",
                OR: [{ trafficBlocking: { countries: { isEmpty: false } } }, { blockedAddresses: { some: {} } }],
            },
            select: { id: true, trafficBlocking: { select: { countries: true } } },
        });
        if (computes.some(({ trafficBlocking }) => trafficBlocking?.countries.length)) {
            await ipCountryService.refresh(now).catch((error: unknown) => {
                console.error("[Traffic blocking] DB-IP country data could not be refreshed.", error);
            });
        }
        await mapConcurrent(computes, 4, ({ id }) => signalServers(id));
        await dataAccess.client.computeBlockedAddress.deleteMany({ where: { expiresAt: { lte: now } } });
        await dataAccess.client.computeBlockedTrafficDay.deleteMany({
            where: { day: { lt: new Date(now.getTime() - BLOCKED_TRAFFIC_RETENTION_DAYS * DAY_MS) } },
        });
    }

    async getView(
        computeId: string,
        viewer: { address: string | null; country: string | null },
        now = new Date(),
    ): Promise<TrafficBlockingView> {
        const since = new Date(new Date(now.toISOString().slice(0, 10)).getTime() - (ACTIVITY_DAYS - 1) * DAY_MS);
        const [settings, addresses, policy, nodes, impact, month, totals] = await Promise.all([
            this.settings(computeId),
            activeAddresses(computeId, now),
            dataAccess.client.computeSecurityPolicy.findUnique({ where: { computeId }, select: { lockdown: true } }),
            dataAccess.client.computeNode.findMany({
                where: { computeId, status: "ACTIVE" },
                select: { name: true, agentVersion: true },
                orderBy: { name: "asc" },
            }),
            this.cloudflareOnlyImpact(computeId),
            ipCountryService.currentMonth(),
            dataAccess.client.computeBlockedTrafficDay.groupBy({
                by: ["source"],
                where: { computeId, day: { gte: since } },
                _sum: { packets: true },
            }),
        ]);
        const packets = (source: string) => Number(totals.find((total) => total.source === source)?._sum.packets ?? 0);
        const blocksSomething = settings.countries.length > 0 || addresses.length > 0;
        const blockedList = addresses.map(({ address }) => address);
        return {
            lockdownOff: policy?.lockdown === "OFF",
            countries: settings.countries,
            addresses: addresses.map((entry) => ({
                id: entry.id,
                address: entry.address,
                note: entry.note,
                expiresAt: entry.expiresAt?.toISOString() ?? null,
            })),
            cloudflareOnly: settings.cloudflareOnly,
            cloudflareOnlyImpact: impact,
            countryDataMonth: month,
            outdatedServers: blocksSomething
                ? nodes.filter((node) => !agentSupportsBlocking(node.agentVersion)).map((node) => node.name)
                : [],
            activity: {
                days: ACTIVITY_DAYS,
                countries: totals
                    .filter((total) => total.source !== BLOCKED_ADDRESSES_SOURCE)
                    .map((total) => ({ country: total.source, packets: packets(total.source) }))
                    .filter((total) => total.packets > 0)
                    .sort((a, b) => b.packets - a.packets),
                addressPackets: packets(BLOCKED_ADDRESSES_SOURCE),
            },
            viewer: { ...viewer, addressBlocked: isAddressBlocked(viewer.address, blockedList) },
        };
    }

    private async cloudflareOnlyImpact(computeId: string) {
        const routes = await dataAccess.client.appDomain.findMany({
            where: { app: { environment: { computeId } } },
            select: {
                hostname: true,
                domainId: true,
                cloudflareProxied: true,
                app: { select: { environment: { select: { id: true, type: true } } } },
            },
        });
        return cloudflareOnlyImpact(
            routes.map((route) => ({
                hostname: route.hostname,
                domainId: route.domainId,
                cloudflareProxied: route.cloudflareProxied,
                environmentId: route.app.environment.id,
                environmentType: route.app.environment.type,
            })),
        );
    }

    private async countryData() {
        const existing = await ipCountryService.ranges();
        if (existing) return existing;
        try {
            await ipCountryService.refresh();
        } catch (error) {
            console.error("[Traffic blocking] DB-IP country data could not be downloaded.", error);
            throw new ServiceException("Country data could not be downloaded from DB-IP. Try again in a minute.");
        }
        const data = await ipCountryService.ranges();
        if (!data)
            throw new ServiceException("Country data could not be downloaded from DB-IP. Try again in a minute.");
        return data;
    }

    private async changed(computeId: string) {
        await signalServers(computeId);
    }
}

async function signalServers(computeId: string) {
    const nodes = await dataAccess.client.computeNode.findMany({ where: { computeId }, select: { id: true } });
    for (const { id } of nodes) signalNodeWork(id);
}

/** So a Server fetches ranges again only when they change. */
function countryRangesHash(datasetSha: string | undefined, countries: string[]) {
    if (countries.length === 0 || !datasetSha) return "";
    return createHash("sha256")
        .update(`${datasetSha}:${[...countries].sort().join(",")}`)
        .digest("hex");
}

const trafficBlockingService = new TrafficBlockingService();
export default trafficBlockingService;
