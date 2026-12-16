import type { AlertRow } from "@/shared/contracts/app/alerts";
import type { AppDomainRow } from "@/shared/contracts/app/domains";
import { appDomainsSummary } from "./domain-status.utils";
import { ALL_COMPUTES, certificateAlertsByEntry, filterEntries, placesOf, wantsFilters } from "./domains-view.utils";

const appDomain = (address: string, app: string, environmentId: string): AppDomainRow => ({
    id: address,
    address,
    status: "ACTIVE",
    statusMessage: null,
    app: { id: app, name: app, projectId: "p", environmentId },
});

const places = placesOf([
    {
        name: "Shop",
        environments: [
            { id: "e-prod", name: "production", computeId: "c-1" },
            { id: "e-staging", name: "staging", computeId: "c-2" },
        ],
    },
]);

const entries = [
    { name: "shop.test", computeId: "c-1", appDomains: [appDomain("www.shop.test", "web", "e-prod")] },
    {
        name: "other.test",
        computeId: null,
        appDomains: [appDomain("api.other.test", "api", "e-prod"), appDomain("beta.other.test", "web", "e-staging")],
    },
];
const filter = (search: string, computeId = ALL_COMPUTES) =>
    filterEntries(entries, { search, computeId }, places, ({ computeId }) => computeId);

describe("Domains filters", () => {
    it("names each Environment's place, in the product's words", () => {
        expect(places.get("e-staging")).toEqual({ project: "Shop", environment: "Staging", computeId: "c-2" });
    });

    it("keeps a domain whose name matches whole, and only the App domains that match otherwise", () => {
        expect(filter("shop")).toEqual([entries[0]]);
        expect(filter("api")).toEqual([{ ...entries[1], appDomains: [entries[1].appDomains[0]] }]);
        expect(filter("WEB").map(({ appDomains }) => appDomains.map(({ address }) => address))).toEqual([
            ["www.shop.test"],
            ["beta.other.test"],
        ]);
        expect(filter("nothing")).toEqual([]);
    });

    it("keeps a domain that serves every subdomain on the Compute, and the App domains of Apps that run there", () => {
        expect(filter("", "c-1").map(({ name, appDomains }) => [name, appDomains.length])).toEqual([
            ["shop.test", 1],
            ["other.test", 1],
        ]);
        expect(filter("", "c-2")).toEqual([{ ...entries[1], appDomains: [entries[1].appDomains[1]] }]);
        expect(filter("", "c-3")).toEqual([]);
    });

    it("offers filters once the list is long", () => {
        expect(wantsFilters([], [])).toBe(false);
        const many = Array.from({ length: 6 }, () => ({ appDomains: [] })) as never[];
        expect(wantsFilters(many, [])).toBe(true);
        const generated = { computeId: "c-1", name: "b.test", appDomains: Array(41).fill(entries[0].appDomains[0]) };
        expect(wantsFilters([], [generated])).toBe(true);
    });

    it("sums up App domains: attention first, then how many are live", () => {
        expect(appDomainsSummary([])).toEqual({ text: "No App domains", attention: false });
        expect(appDomainsSummary([{ status: "ACTIVE" }, { status: "ERROR" }])).toEqual({
            text: "1 needs attention",
            attention: true,
        });
        expect(appDomainsSummary([{ status: "ERROR" }, { status: "ERROR" }]).text).toBe("2 need attention");
        expect(appDomainsSummary([{ status: "ACTIVE" }, { status: "STARTING" }]).text).toBe("1 of 2 live");
        expect(appDomainsSummary([{ status: "ACTIVE" }]).text).toBe("1 live");
    });
});

describe("certificateAlertsByEntry", () => {
    const alert = (overrides: Partial<AlertRow>): AlertRow => ({
        id: "a",
        kind: "CERTIFICATE_EXPIRING",
        subjectName: "shop.test",
        path: "/domains?domain=domain-1",
        detail: "Expiring",
        appId: null,
        openedAt: new Date(0),
        resolvedAt: null,
        read: false,
        ...overrides,
    });

    it("groups the open certificate Alerts by the Domains entry they link to", () => {
        const byEntry = certificateAlertsByEntry([
            alert({ id: "1" }),
            alert({ id: "2", kind: "CERTIFICATE_FAILED" }),
            alert({ id: "3", path: "/domains?domain=acme.fastploy.app" }),
            alert({ id: "4", resolvedAt: new Date(1) }),
            alert({ id: "5", kind: "REPLICA_CRASH_LOOP" }),
            alert({ id: "6", path: "/domains" }),
        ]);
        expect([...byEntry].map(([entry, alerts]) => [entry, alerts.map(({ id }) => id)])).toEqual([
            ["domain-1", ["1", "2"]],
            ["acme.fastploy.app", ["3"]],
        ]);
    });
});
