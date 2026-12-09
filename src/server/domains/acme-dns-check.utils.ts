import { Resolver } from "node:dns/promises";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Before answering a challenge the worker checks that every authoritative nameserver has the value, since Let's Encrypt
 * may ask any of them, and that `_acme-challenge.<name>` reaches the delegation, so a missing record fails with the
 * record to add rather than Let's Encrypt's opaque refusal.
 */

const MAX_CNAME_HOPS = 8;
const POLL_MS = 2_000;

export type Lookup = {
    resolveNs(name: string): Promise<string[]>;
    resolve4(name: string): Promise<string[]>;
    resolveCnameAt(servers: string[], name: string): Promise<string[]>;
    resolveTxtAt(servers: string[], name: string): Promise<string[]>;
};

const at = (servers: string[]) => {
    const resolver = new Resolver({ timeout: 3_000, tries: 2 });
    resolver.setServers(servers);
    return resolver;
};

const systemLookup: Lookup = {
    resolveNs: (name) => new Resolver().resolveNs(name),
    resolve4: (name) => new Resolver().resolve4(name),
    resolveCnameAt: (servers, name) => at(servers).resolveCname(name),
    resolveTxtAt: async (servers, name) => (await at(servers).resolveTxt(name)).map((chunks) => chunks.join("")),
};

const missing = (error: unknown) =>
    ["ENODATA", "ENOTFOUND", "NOTFOUND"].includes((error as { code?: string }).code ?? "");

/** The closest enclosing name with NS records. */
async function authoritativeServers(name: string, lookup: Lookup): Promise<string[][]> {
    const labels = name.split(".");
    for (let index = 0; index < labels.length - 1; index++) {
        const zone = labels.slice(index).join(".");
        const servers = await lookup.resolveNs(zone).catch((error: unknown) => {
            if (missing(error)) return [];
            throw error;
        });
        if (servers.length > 0) return Promise.all(servers.sort().map((server) => lookup.resolve4(server)));
    }
    throw new Error(`No nameserver answers for ${name}.`);
}

export const AcmeDnsCheckUtils = {
    /** Throws once `timeoutMs` passed, naming the nameservers that still do not. */
    async waitForTxt(name: string, value: string, timeoutMs: number, lookup: Lookup = systemLookup): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        const servers = await authoritativeServers(name, lookup);
        for (;;) {
            const answers = await Promise.all(
                servers.map((addresses) => lookup.resolveTxtAt(addresses, name).catch(() => [] as string[])),
            );
            const behind = servers.filter((_, index) => !answers[index]?.includes(value));
            if (behind.length === 0) return;
            if (Date.now() >= deadline)
                throw new Error(
                    `The challenge for ${name} has not reached its nameservers ${behind.map((addresses) => addresses.join(" ")).join(", ")} yet.`,
                );
            await sleep(POLL_MS);
        }
    },

    /**
     * A record just written takes a moment to reach every nameserver. Throws once `timeoutMs` passed, naming the record
     * to add.
     */
    async waitForDelegation(name: string, target: string, timeoutMs: number, lookup: Lookup = systemLookup) {
        const deadline = Date.now() + timeoutMs;
        while (!(await this.reachesDelegation(name, target, lookup))) {
            if (Date.now() >= deadline)
                throw new Error(`_acme-challenge.${name} must be a CNAME record pointing at ${target}.`);
            await sleep(POLL_MS);
        }
    },

    /** Each name's own nameservers are asked, never a resolver's cache, as Let's Encrypt asks. */
    async reachesDelegation(name: string, target: string, lookup: Lookup = systemLookup): Promise<boolean> {
        let current = `_acme-challenge.${name}`;
        for (let hop = 0; hop < MAX_CNAME_HOPS && current !== target; hop++) {
            const [servers = []] = await authoritativeServers(current, lookup).catch(() => []);
            if (servers.length === 0) return false;
            const [next] = await lookup.resolveCnameAt(servers, current).catch((error: unknown) => {
                if (missing(error)) return [] as string[];
                throw error;
            });
            if (!next) return false;
            current = next.replace(/\.$/, "").toLowerCase();
        }
        return current === target;
    },
};
