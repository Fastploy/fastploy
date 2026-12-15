/** A fake DNS: each server answers from its own table, keyed by "type name". */
const dns = vi.hoisted(() => {
    const publicAnswers = new Map<string, string[] | string>();
    const authoritative = new Map<string, Map<string, string[] | string>>();
    const answer = (table: Map<string, string[] | string> | undefined, key: string) => {
        const value = table?.get(key);
        if (typeof value === "string") return Promise.reject(Object.assign(new Error(value), { code: value }));
        return value
            ? Promise.resolve(value)
            : Promise.reject(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }));
    };
    class Resolver {
        private servers: string[] = [];
        setServers(servers: string[]) {
            this.servers = servers;
        }
        private table() {
            return this.servers[0] === "1.1.1.1" ? publicAnswers : authoritative.get(this.servers[0]);
        }
        resolveCname(name: string) {
            return answer(this.table(), `CNAME ${name}`);
        }
        resolveNs(name: string) {
            return answer(this.table(), `NS ${name}`);
        }
        resolve4(name: string) {
            return answer(this.table(), `A ${name}`);
        }
        resolve6(name: string) {
            return answer(this.table(), `AAAA ${name}`);
        }
        resolveTxt(name: string) {
            return answer(this.table(), `TXT ${name}`);
        }
    }
    return { publicAnswers, authoritative, Resolver };
});
vi.mock("node:dns/promises", () => ({ Resolver: dns.Resolver }));

import domainDns, { DomainDnsUnavailableError } from "./domain-dns.adapter";

describe("DomainDnsAdapter", () => {
    beforeEach(() => {
        dns.publicAnswers.clear();
        dns.authoritative.clear();
        dns.publicAnswers.set("NS example.com", ["ns1.dns.example.net", "ns2.dns.example.net"]);
        dns.publicAnswers.set("A ns1.dns.example.net", ["192.0.2.53"]);
        dns.publicAnswers.set("A ns2.dns.example.net", ["192.0.2.54"]);
        dns.authoritative.set("192.0.2.53", new Map([["CNAME www.example.com", ["Compute-1.Fastploy.app."]]]));
    });

    it("asks the zone's own nameservers for a CNAME public resolvers may not show yet", async () => {
        await expect(domainDns.cnames("www.example.com")).resolves.toEqual([]);
        await expect(domainDns.authoritativeCnames("www.example.com")).resolves.toEqual(["compute-1.fastploy.app"]);
        await expect(domainDns.authoritativeCnames("api.example.com")).resolves.toEqual([]);
    });

    it("finds the zone of a delegated subdomain before its parent's, and stops at the registrable domain", async () => {
        dns.publicAnswers.set("NS eu.example.com", ["ns.eu.example.net"]);
        dns.publicAnswers.set("A ns.eu.example.net", ["198.51.100.53"]);
        dns.authoritative.set("198.51.100.53", new Map([["CNAME shop.eu.example.com", ["compute-2.fastploy.app"]]]));
        await expect(domainDns.authoritativeCnames("shop.eu.example.com")).resolves.toEqual(["compute-2.fastploy.app"]);

        // No zone up to the registrable domain: nobody to ask, never the public suffix's servers.
        dns.publicAnswers.set("NS co.uk", ["ns.nic.uk"]);
        await expect(domainDns.authoritativeCnames("www.shop.co.uk")).resolves.toBeUndefined();
    });

    it("tells a zone Cloudflare serves by its nameservers, and counts an unknown zone as elsewhere", async () => {
        await expect(domainDns.onCloudflare("example.com")).resolves.toBe(false);
        dns.publicAnswers.set("NS shop.example", ["Ada.NS.Cloudflare.com.", "bob.ns.cloudflare.com"]);
        await expect(domainDns.onCloudflare("www.shop.example")).resolves.toBe(true);
        await expect(domainDns.onCloudflare("unknown.example")).resolves.toBe(false);
        dns.publicAnswers.set("NS broken.example", "ETIMEOUT");
        await expect(domainDns.onCloudflare("broken.example")).resolves.toBe(false);
    });

    it("says it cannot tell when the nameservers do not answer, instead of reporting the record missing", async () => {
        dns.authoritative.set("192.0.2.53", new Map([["CNAME www.example.com", "ETIMEOUT"]]));
        await expect(domainDns.authoritativeCnames("www.example.com")).resolves.toBeUndefined();
        dns.publicAnswers.set("NS example.com", "ESERVFAIL");
        await expect(domainDns.authoritativeCnames("www.example.com")).resolves.toBeUndefined();
    });

    it("reads public records, treating a missing name as empty and a failing resolver as unavailable", async () => {
        dns.publicAnswers.set("TXT example.com", [["v=spf1 ", "-all"]] as never);
        dns.publicAnswers.set("A www.example.com", ["203.0.113.9"]);
        await expect(domainDns.txt("example.com")).resolves.toEqual(["v=spf1 -all"]);
        await expect(domainDns.addresses("www.example.com")).resolves.toEqual({ ipv4: ["203.0.113.9"], ipv6: [] });
        dns.publicAnswers.set("CNAME www.example.com", "ETIMEOUT");
        await expect(domainDns.cnames("www.example.com")).rejects.toBeInstanceOf(DomainDnsUnavailableError);
    });
});
