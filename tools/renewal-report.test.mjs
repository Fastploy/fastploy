import { describe, expect, it } from "vitest";
import {
    certificateExpiry,
    domainExpiry,
    parseArguments,
    rdapServer,
    renewalLevel,
    renewalReport,
    reportLevel,
    updateRenewalIssue,
    withRetries,
} from "./renewal-report.mjs";

const NOW = new Date("2026-11-24T02:00:00Z");
const BOOTSTRAP = {
    services: [
        [["com", "net"], ["https://rdap.verisign.com/com/v1/"]],
        [["app", "dev"], ["https://pubapi.registry.google/rdap/"]],
    ],
};
const days = (count) => new Date(NOW.getTime() + count * 86_400_000).toISOString();
const noWait = { wait: async () => {} };

describe("RDAP", () => {
    it("finds the registry of each domain's top-level domain in the IANA bootstrap", () => {
        expect(rdapServer(BOOTSTRAP, "fastploy.com")).toBe("https://rdap.verisign.com/com/v1/");
        expect(rdapServer(BOOTSTRAP, "Fastploy.App")).toBe("https://pubapi.registry.google/rdap/");
        expect(() => rdapServer(BOOTSTRAP, "fastploy.io")).toThrow("No RDAP server for .io");
    });

    it("reads the registration's expiration event", async () => {
        const urls = [];
        const fetchJson = async (url) => {
            urls.push(url);
            if (url.endsWith("dns.json")) return BOOTSTRAP;
            return {
                events: [
                    { eventAction: "registration", eventDate: days(-900) },
                    { eventAction: "expiration", eventDate: days(40) },
                ],
            };
        };
        expect(await domainExpiry("fastploy.app", { fetchJson })).toEqual(new Date(days(40)));
        expect(urls).toEqual([
            "https://data.iana.org/rdap/dns.json",
            "https://pubapi.registry.google/rdap/domain/fastploy.app",
        ]);
    });

    it("fails when the registry does not say when the domain expires", async () => {
        const fetchJson = async (url) => (url.endsWith("dns.json") ? BOOTSTRAP : { events: [] });
        await expect(domainExpiry("fastploy.com", { fetchJson })).rejects.toThrow("no expiration date");
    });
});

describe("TLS", () => {
    it("reads the expiry of the certificate the hostname serves", async () => {
        const peerCertificate = async (hostname) => {
            expect(hostname).toBe("app.fastploy.com");
            return { valid_to: "Feb 21 23:59:59 2027 GMT" };
        };
        expect(await certificateExpiry("app.fastploy.com", { peerCertificate })).toEqual(
            new Date("2027-02-21T23:59:59Z"),
        );
    });
});

describe("retries", () => {
    it("tries a failing lookup three times before giving up", async () => {
        let calls = 0;
        const flaky = async () => {
            calls += 1;
            if (calls < 3) throw new Error("ETIMEDOUT");
            return "ok";
        };
        expect(await withRetries(flaky, noWait)).toBe("ok");
        calls = -10;
        await expect(withRetries(flaky, noWait)).rejects.toThrow("ETIMEDOUT");
        expect(calls).toBe(-7);
    });
});

describe("levels", () => {
    it("warns at 30, 14 and 7 days, and treats an expired item as the most urgent", () => {
        expect(renewalLevel(31)).toBe(0);
        expect(renewalLevel(30)).toBe(30);
        expect(renewalLevel(15)).toBe(30);
        expect(renewalLevel(14)).toBe(14);
        expect(renewalLevel(8)).toBe(14);
        expect(renewalLevel(7)).toBe(7);
        expect(renewalLevel(-2)).toBe(7);
    });

    it("reads the level a report recorded, none for another body", () => {
        expect(reportLevel("<!-- renewal-level: 14 -->\nbody")).toBe(14);
        expect(reportLevel("A body someone wrote")).toBe(0);
        expect(reportLevel(undefined)).toBe(0);
    });
});

describe("report", () => {
    const checks = [
        { kind: "Domain", name: "fastploy.com", expires: new Date(days(200)) },
        { kind: "Domain", name: "fastploy.app", expires: new Date(days(12)) },
        { kind: "Certificate", name: "app.fastploy.com", expires: new Date(days(29)) },
        { kind: "Certificate", name: "vault.zeeli.dev", error: "connect ECONNREFUSED" },
    ];

    it("lists what is due with its level, failed lookups, and the most urgent level", () => {
        const report = renewalReport(checks, NOW);
        expect(report.attention).toBe(3);
        expect(report.failed).toBe(1);
        expect(report.level).toBe(14);
        expect(report.markdown.split("\n")[0]).toBe("<!-- renewal-level: 14 -->");
        expect(report.markdown).toContain("| Domain | fastploy.app | 2026-12-06 | 12 | 14 days |");
        expect(report.markdown).toContain("| Certificate | app.fastploy.com | 2026-12-23 | 29 | 30 days |");
        expect(report.markdown).toContain("| Certificate | vault.zeeli.dev | lookup failed: connect ECONNREFUSED |");
        expect(report.markdown).not.toContain("| fastploy.com |");
    });

    it("needs no attention when everything is more than 30 days away", () => {
        const report = renewalReport([checks[0]], NOW);
        expect(report).toMatchObject({ attention: 0, failed: 0, level: 0 });
    });
});

/** A stand-in for the GitHub CLI: `issue list` answers `issues`, `issue view` answers `body`. */
function fakeGh(issues, body = "") {
    const calls = [];
    const gh = (args) => {
        calls.push(args.join(" "));
        if (args[1] === "list") return JSON.stringify(issues);
        if (args[1] === "view") return JSON.stringify({ body });
        return "";
    };
    return { gh, calls };
}

describe("rolling issue", () => {
    const TITLE = "Renewals due";
    const due = (level) => ({ attention: 1, level, markdown: `<!-- renewal-level: ${level} -->\n` });

    it("closes the issue when nothing is due", () => {
        const { gh, calls } = fakeGh([{ number: 4, title: TITLE, state: "OPEN" }]);
        expect(updateRenewalIssue(TITLE, { attention: 0, level: 0 }, "report.md", gh)).toBe("closed");
        expect(calls.at(-1)).toMatch(/^issue close 4 --comment /);
    });

    it("opens the issue the first time something is due, without a separate comment", () => {
        const { gh, calls } = fakeGh([]);
        expect(updateRenewalIssue(TITLE, due(30), "report.md", gh)).toBe("created");
        expect(calls.filter((call) => call.startsWith("issue comment"))).toEqual([]);
    });

    it("comments when an open issue's level escalates, because editing a body notifies nobody", () => {
        const { gh, calls } = fakeGh([{ number: 4, title: TITLE, state: "OPEN" }], "<!-- renewal-level: 30 -->\n");
        expect(updateRenewalIssue(TITLE, due(14), "report.md", gh)).toBe("updated, escalated to 14 days");
        expect(calls).toContain("issue edit 4 --body-file report.md");
        expect(calls.at(-1)).toMatch(/^issue comment 4 --body .*within 14 days/);
    });

    it("stays quiet while the level is unchanged", () => {
        const { gh, calls } = fakeGh([{ number: 4, title: TITLE, state: "OPEN" }], "<!-- renewal-level: 14 -->\n");
        expect(updateRenewalIssue(TITLE, due(14), "report.md", gh)).toBe("updated");
        expect(calls.filter((call) => call.startsWith("issue comment"))).toEqual([]);
    });
});

describe("arguments", () => {
    const complete = [
        "--domains",
        "fastploy.com",
        "--hostnames",
        "app.fastploy.com",
        "--issue",
        "Renewals due",
        "--out",
        "r.md",
    ];

    it("splits the domain and hostname lists on any whitespace, as the workflow passes them", () => {
        expect(
            parseArguments(complete.with(1, " fastploy.com\nfastploy.app  zeeli.dev ").with(3, "app.fastploy.com ")),
        ).toEqual({
            domains: ["fastploy.com", "fastploy.app", "zeeli.dev"],
            hostnames: ["app.fastploy.com"],
            title: "Renewals due",
            out: "r.md",
        });
    });

    it("refuses to run without every option, or with one left empty", () => {
        for (const name of ["--domains", "--hostnames", "--issue", "--out"]) {
            const index = complete.indexOf(name);
            const without = complete.filter((_, at) => at !== index && at !== index + 1);
            expect(() => parseArguments(without), name).toThrow("Usage: node tools/renewal-report.mjs");
            expect(() => parseArguments(complete.with(index + 1, "")), name).toThrow("Usage:");
        }
    });
});
