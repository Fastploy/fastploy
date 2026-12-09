#!/usr/bin/env node
/**
 * Watches what lapses when nobody renews it: the registration of the platform's own domains, read from their registries
 * over RDAP, and the TLS certificates its public hostnames serve. Customer domains are not checked.
 *
 *   node tools/renewal-report.mjs --domains "fastploy.com fastploy.app" --hostnames "app.fastploy.com" \
 *     --issue "Renewals due" --out report.md
 *
 * Anything within 30 days, or a lookup that failed, keeps one rolling issue open (tools/rolling-issue.mjs); it closes
 * once everything is further away. The levels are 30, 14 and 7 days, and an open issue gets a comment each time its
 * level drops, because rewriting a body notifies nobody. It exits with 1 when a lookup failed, so an outage never reads
 * as nothing being due. It calls the GitHub CLI, which reads GH_TOKEN and GH_REPO.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";
import { closeIssue, findIssue, openIssue } from "./rolling-issue.mjs";

const BOOTSTRAP_URL = "https://data.iana.org/rdap/dns.json";
const DAY_MS = 86_400_000;
const LEVELS = [7, 14, 30];
const TIMEOUT_MS = 20_000;

const defaultGh = (args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

async function defaultFetchJson(url) {
    const response = await fetch(url, {
        headers: { accept: "application/rdap+json, application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response.json();
}

/** The certificate `hostname` serves on 443, after the usual verification: an invalid one fails the lookup. */
function defaultPeerCertificate(hostname) {
    return new Promise((resolve, reject) => {
        const socket = tls.connect({ host: hostname, port: 443, servername: hostname, timeout: TIMEOUT_MS }, () => {
            const certificate = socket.getPeerCertificate();
            socket.end();
            resolve(certificate);
        });
        socket.once("timeout", () => socket.destroy(new Error(`${hostname}:443 timed out`)));
        socket.once("error", reject);
    });
}

/** Three tries with a short pause between them, so one dropped connection does not open the issue. */
export async function withRetries(lookup, { attempts = 3, wait = () => sleep(5_000) } = {}) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await lookup();
        } catch (error) {
            if (attempt >= attempts) throw error;
            await wait();
        }
    }
}

/** The RDAP base URL of the registry of `domain`'s top-level domain, from IANA's bootstrap file. */
export function rdapServer(bootstrap, domain) {
    const tld = domain.toLowerCase().split(".").at(-1);
    const service = bootstrap.services.find(([tlds]) => tlds.includes(tld));
    if (!service) throw new Error(`No RDAP server for .${tld}`);
    return service[1].find((url) => url.startsWith("https://")) ?? service[1][0];
}

export async function domainExpiry(domain, { fetchJson = defaultFetchJson } = {}) {
    const server = rdapServer(await fetchJson(BOOTSTRAP_URL), domain);
    const record = await fetchJson(new URL(`domain/${domain.toLowerCase()}`, server).href);
    const expiration = record.events?.find((event) => event.eventAction === "expiration")?.eventDate;
    if (!expiration) throw new Error("the registry gave no expiration date");
    return new Date(expiration);
}

export async function certificateExpiry(hostname, { peerCertificate = defaultPeerCertificate } = {}) {
    const expires = new Date((await peerCertificate(hostname)).valid_to);
    if (Number.isNaN(expires.getTime())) throw new Error("the certificate has no expiry date");
    return expires;
}

/** 30, 14 or 7 for something due within that many days, the most urgent first; 0 when it is further away. */
export function renewalLevel(daysLeft) {
    return LEVELS.find((level) => daysLeft <= level) ?? 0;
}

/** The level a report recorded in its first line, so the next run knows whether it escalated. */
export function reportLevel(body) {
    return Number(/<!-- renewal-level: (\d+) -->/.exec(body ?? "")?.[1] ?? 0);
}

function reportRow(check, now) {
    if (check.error) return `| ${check.kind} | ${check.name} | lookup failed: ${check.error} | | |`;
    const daysLeft = Math.floor((check.expires.getTime() - now.getTime()) / DAY_MS);
    return `| ${check.kind} | ${check.name} | ${check.expires.toISOString().slice(0, 10)} | ${daysLeft} | ${renewalLevel(daysLeft)} days |`;
}

const isDue = (check, now) => check.error || renewalLevel((check.expires.getTime() - now.getTime()) / DAY_MS) > 0;

/** The Markdown report of the checks that need attention, and the most urgent level among them. */
export function renewalReport(checks, now = new Date()) {
    const due = checks.filter((check) => isDue(check, now));
    const levels = due
        .filter((check) => !check.error)
        .map((check) => renewalLevel((check.expires.getTime() - now.getTime()) / DAY_MS));
    const level = levels.length > 0 ? Math.min(...levels) : 0;
    const lines = [
        `<!-- renewal-level: ${level} -->`,
        "Something the platform depends on lapses soon, or could not be checked. Renew it before it expires: a lapsed",
        "domain takes every hostname with it, and a lapsed certificate stops Servers and browsers from connecting.",
        "The owner checklist in deploy/README.md#renewals says where each one is renewed.",
        "",
        "| What | Name | Expires | Days left | Level |",
        "| --- | --- | --- | --- | --- |",
        ...due.map((check) => reportRow(check, now)),
    ];
    return {
        attention: due.length,
        failed: due.filter((check) => check.error).length,
        level,
        markdown: `${lines.join("\n")}\n`,
    };
}

/** Opens, rewrites or closes the rolling issue, and comments when an open issue's level drops. */
export function updateRenewalIssue(title, report, bodyFile, gh = defaultGh) {
    if (report.attention === 0) {
        closeIssue(title, "Every domain and certificate is more than 30 days from expiry.", gh);
        return "closed";
    }
    const existing = findIssue(title, gh);
    const previous =
        existing?.state === "OPEN"
            ? reportLevel(JSON.parse(gh(["issue", "view", String(existing.number), "--json", "body"])).body)
            : 0;
    const outcome = openIssue(title, bodyFile, gh);
    if (!(previous && report.level && report.level < previous)) return outcome;
    gh([
        "issue",
        "comment",
        String(existing.number),
        "--body",
        `Something now expires within ${report.level} days. See the table above.`,
    ]);
    return `${outcome}, escalated to ${report.level} days`;
}

async function check(kind, name, lookup) {
    try {
        return { kind, name, expires: await withRetries(lookup) };
    } catch (error) {
        return { kind, name, error: error instanceof Error ? error.message : String(error) };
    }
}

function option(args, name) {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
}

/** The domains and hostnames to check, each list split on whitespace, the issue title and the report file. */
export function parseArguments(args) {
    const [domains, hostnames, title, out] = ["--domains", "--hostnames", "--issue", "--out"].map((name) =>
        option(args, name),
    );
    if (!domains || !hostnames || !title || !out) {
        throw new Error(
            "Usage: node tools/renewal-report.mjs --domains LIST --hostnames LIST --issue TITLE --out FILE",
        );
    }
    const list = (names) => names.split(/\s+/).filter(Boolean);
    return { domains: list(domains), hostnames: list(hostnames), title, out };
}

async function main(args) {
    const { domains, hostnames, title, out } = parseArguments(args);
    const checks = await Promise.all([
        ...domains.map((domain) => check("Domain", domain, () => domainExpiry(domain))),
        ...hostnames.map((hostname) => check("Certificate", hostname, () => certificateExpiry(hostname))),
    ]);
    for (const item of checks) {
        console.log(`${item.kind} ${item.name}: ${item.error ? `failed (${item.error})` : item.expires.toISOString()}`);
    }
    const report = renewalReport(checks);
    writeFileSync(out, report.markdown);
    console.log(`${title}: ${updateRenewalIssue(title, report, out)}`);
    if (report.failed > 0) process.exitCode = 1;
}

if (import.meta.main) await main(process.argv.slice(2));
