import { Resolver } from "node:dns/promises";
import { getDomain } from "tldts";
import { ServiceException } from "@/shared/model/service.exception.model";

export class DomainDnsUnavailableError extends ServiceException {
    constructor() {
        super("Public DNS could not be checked. Try again shortly.");
    }
}

const NOT_FOUND = ["ENOTFOUND", "ENODATA"];
const hostname = (name: string) => name.toLowerCase().replace(/\.$/, "");

class DomainDnsAdapter {
    private resolver(servers = ["1.1.1.1", "8.8.8.8"]) {
        const resolver = new Resolver({ timeout: 2_000, tries: 1 });
        resolver.setServers(servers);
        return resolver;
    }

    private async records<T>(request: () => Promise<T[]>): Promise<T[]> {
        try {
            return await request();
        } catch (error) {
            if (NOT_FOUND.includes(String(Object(error).code))) return [];
            throw new DomainDnsUnavailableError();
        }
    }

    async txt(name: string): Promise<string[]> {
        const records = await this.records(() => this.resolver().resolveTxt(name));
        return records.map((parts) => parts.join(""));
    }

    async cnames(name: string): Promise<string[]> {
        return (await this.records(() => this.resolver().resolveCname(name))).map(hostname);
    }

    async addresses(name: string) {
        const resolver = this.resolver();
        const [ipv4, ipv6] = await Promise.all([
            this.records(() => resolver.resolve4(name)),
            this.records(() => resolver.resolve6(name)),
        ]);
        return { ipv4, ipv6 };
    }

    /**
     * Asks the zone's own nameservers: public resolvers remember a missing name for the zone's negative TTL, often an
     * hour.
     */
    async authoritativeCnames(name: string): Promise<string[] | undefined> {
        try {
            const servers = await this.nameservers(name);
            if (servers.length === 0) return undefined;
            return await this.records(() => this.resolver(servers).resolveCname(name)).then((names) =>
                names.map(hostname),
            );
        } catch {
            return undefined;
        }
    }

    /** Cloudflare serves a zone from nameservers it names `<name>.ns.cloudflare.com`. Unknown counts as no. */
    async onCloudflare(name: string): Promise<boolean> {
        const names = await this.zoneNameservers(name).catch((): string[] => []);
        return names.length > 0 && names.every((server) => hostname(server).endsWith(".ns.cloudflare.com"));
    }

    private async nameservers(name: string): Promise<string[]> {
        const names = await this.zoneNameservers(name);
        const addresses = await Promise.all(
            names.slice(0, 2).map((server) => this.records(() => this.resolver().resolve4(server))),
        );
        return addresses.flat();
    }

    /** The name itself first, since it can be a zone of its own, then its parents up to the registrable domain. */
    private async zoneNameservers(name: string): Promise<string[]> {
        const registrable = getDomain(name, { allowPrivateDomains: true }) ?? name;
        const labels = name.split(".");
        const zones = labels.map((_, index) => labels.slice(index).join("."));
        for (const zone of zones.slice(0, zones.indexOf(registrable) + 1 || undefined)) {
            const names = await this.records(() => this.resolver().resolveNs(zone));
            if (names.length > 0) return names;
        }
        return [];
    }
}
export default new DomainDnsAdapter();
