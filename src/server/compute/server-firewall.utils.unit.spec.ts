import type { Prisma } from "@prisma/client";
import { cleanSecurityReport, securityReportAsJson } from "@/__tests__/server-security-test.utils";
import { firewallGone, firewallWorks } from "./server-firewall.utils";

const NOW = new Date("2026-12-10T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

function report(loaded: boolean, collectedAt: Date) {
    const facts = cleanSecurityReport(collectedAt);
    facts.firewall = { nftablesTables: ["inet fastploy"], ufwActive: false, filtering: loaded };
    return { facts: securityReportAsJson(facts) as Prisma.JsonObject, collectedAt };
}

type Evidence = Parameters<typeof firewallWorks>[0];
const evidence = (given: Partial<Evidence>): Evidence => ({
    securityAppliedAt: null,
    securityFailedAt: null,
    securityApplyError: null,
    securityReport: null,
    compute: { securityPolicy: { lockdown: "STANDARD" } },
    ...given,
});
const failed = { securityFailedAt: minutesAgo(10), securityApplyError: "firewall: refused" };

describe("firewallWorks", () => {
    it.each<[string, Partial<Evidence>, boolean | null]>([
        ["nothing is known", {}, null],
        ["the lockdown was applied", { securityAppliedAt: minutesAgo(10) }, true],
        ["the first lockdown failed", failed, false],
        ["a report came first", { securityReport: report(true, NOW) }, true],
        [
            "a report after it was applied misses it",
            { securityAppliedAt: minutesAgo(10), securityReport: report(false, NOW) },
            false,
        ],
        [
            "a report from before it was applied misses it",
            { securityAppliedAt: minutesAgo(10), securityReport: report(false, minutesAgo(11)) },
            true,
        ],
        ["another part of the lockdown failed", { ...failed, securityReport: report(true, NOW) }, true],
        [
            "the last report before a failure shows it",
            { ...failed, securityAppliedAt: minutesAgo(60), securityReport: report(true, minutesAgo(11)) },
            null,
        ],
        [
            "the last report before a failure misses it",
            { ...failed, securityReport: report(false, minutesAgo(11)) },
            false,
        ],
        [
            "the lockdown is off, so the table alone counts",
            { compute: { securityPolicy: { lockdown: "OFF" } }, securityReport: report(false, NOW) },
            true,
        ],
        [
            "a Compute that never chose a lockdown has Standard",
            { compute: { securityPolicy: null }, securityReport: report(false, NOW) },
            false,
        ],
    ])("%s", (_case, given, works) => {
        expect(firewallWorks(evidence(given))).toBe(works);
    });
});

describe("firewallGone", () => {
    it("is a firewall reported missing that the Agent had time to put back, and not one that failed", () => {
        const gone = { securityReport: report(false, NOW) };
        expect(firewallGone(evidence({ ...gone, securityAppliedAt: minutesAgo(6) }), NOW)).toBe(true);
        expect(firewallGone(evidence({ ...gone, securityAppliedAt: minutesAgo(4) }), NOW)).toBe(false);
        expect(firewallGone(evidence({ ...gone, ...failed, securityAppliedAt: minutesAgo(60) }), NOW)).toBe(false);
        expect(firewallGone(evidence(gone), NOW)).toBe(false);
        const loaded = { securityReport: report(true, NOW), securityAppliedAt: minutesAgo(6) };
        expect(firewallGone(evidence(loaded), NOW)).toBe(false);
    });
});
