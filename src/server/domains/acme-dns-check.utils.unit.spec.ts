import { AcmeDnsCheckUtils, type Lookup } from "./acme-dns-check.utils";

const notFound = () => Object.assign(new Error("queryNs ENODATA"), { code: "ENODATA" });

/** A small DNS: fastploy.app's zone on two nameservers, example.com's on one, with CNAMEs and TXT values per server. */
function dns({ txt = {}, cname = {} }: { txt?: Record<string, string[]>; cname?: Record<string, string> } = {}) {
    const zones: Record<string, string[]> = {
        "fastploy.app": ["kobe.ns.cloudflare.com", "aryanna.ns.cloudflare.com"],
        "example.com": ["ns1.example.net"],
    };
    const addresses: Record<string, string[]> = {
        "kobe.ns.cloudflare.com": ["108.162.193.1"],
        "aryanna.ns.cloudflare.com": ["108.162.192.2"],
        "ns1.example.net": ["192.0.2.53"],
    };
    const asked: string[][] = [];
    const lookup: Lookup = {
        resolveNs: async (name) => zones[name] ?? Promise.reject(notFound()),
        resolve4: async (name) => addresses[name] ?? [],
        resolveCnameAt: async (servers, name) => {
            asked.push(servers);
            return cname[name] ? [cname[name]] : Promise.reject(notFound());
        },
        resolveTxtAt: async (servers, name) => txt[`${servers[0]} ${name}`] ?? [],
    };
    return { lookup, asked };
}

const target = "4f1c.acme.fastploy.app";

describe("AcmeDnsCheckUtils", () => {
    it("waits until every authoritative nameserver of the zone answers the value", async () => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const txt: Record<string, string[]> = { [`108.162.193.1 ${target}`]: ["older", "value"] };
        const { lookup } = dns({ txt });
        let done = false;
        const waiting = AcmeDnsCheckUtils.waitForTxt(target, "value", 60_000, lookup).then(() => {
            done = true;
        });
        await vi.advanceTimersByTimeAsync(4_000);
        expect(done).toBe(false);
        txt[`108.162.192.2 ${target}`] = ["value"];
        await vi.advanceTimersByTimeAsync(2_000);
        await waiting;
        expect(done).toBe(true);
    });

    it("gives up after its time, naming the nameservers still behind", async () => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const { lookup } = dns({ txt: { [`108.162.193.1 ${target}`]: ["value"] } });
        const waiting = AcmeDnsCheckUtils.waitForTxt(target, "value", 10_000, lookup);
        const failed = expect(waiting).rejects.toThrow(
            `The challenge for ${target} has not reached its nameservers 108.162.192.2 yet.`,
        );
        await vi.advanceTimersByTimeAsync(12_000);
        await failed;
    });

    it("refuses a name no zone holds", async () => {
        await expect(AcmeDnsCheckUtils.waitForTxt("nowhere.invalid", "v", 1, dns().lookup)).rejects.toThrow(
            "No nameserver answers for nowhere.invalid.",
        );
    });

    it("follows the customer's CNAME chain, asking each name's own nameservers, to the delegation", async () => {
        const { lookup, asked } = dns({
            cname: {
                "_acme-challenge.example.com": "challenges.example.com.",
                "challenges.example.com": `${target.toUpperCase()}.`,
            },
        });
        expect(await AcmeDnsCheckUtils.reachesDelegation("example.com", target, lookup)).toBe(true);
        expect(asked).toEqual([["192.0.2.53"], ["192.0.2.53"]]);
        expect(await AcmeDnsCheckUtils.reachesDelegation("other.example.com", target, lookup)).toBe(false);
        const elsewhere = dns({ cname: { "_acme-challenge.example.com": "acme.other-provider.net" } });
        expect(await AcmeDnsCheckUtils.reachesDelegation("example.com", target, elsewhere.lookup)).toBe(false);
    });

    it("waits for a delegation just written, and names the record to add once its time is up", async () => {
        vi.useFakeTimers();
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const cname: Record<string, string> = {};
        const { lookup } = dns({ cname });
        const arrived = AcmeDnsCheckUtils.waitForDelegation("example.com", target, 60_000, lookup);
        await vi.advanceTimersByTimeAsync(4_000);
        cname["_acme-challenge.example.com"] = target;
        await vi.advanceTimersByTimeAsync(2_000);
        await arrived;
        const missing = AcmeDnsCheckUtils.waitForDelegation("other.example.com", target, 10_000, lookup);
        const failed = expect(missing).rejects.toThrow(
            `_acme-challenge.other.example.com must be a CNAME record pointing at ${target}.`,
        );
        await vi.advanceTimersByTimeAsync(12_000);
        await failed;
    });

    it("stops at a CNAME loop", async () => {
        const { lookup } = dns({
            cname: { "_acme-challenge.example.com": "a.example.com", "a.example.com": "_acme-challenge.example.com" },
        });
        expect(await AcmeDnsCheckUtils.reachesDelegation("example.com", target, lookup)).toBe(false);
    });
});
