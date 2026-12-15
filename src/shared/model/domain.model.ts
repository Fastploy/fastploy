import * as z from "zod";
import { hostnameZodModel } from "./app-domain.model";

export const domainStatusZodModel = z.enum(["PENDING", "VERIFIED"]);

export const domainCreateZodModel = z.object({ name: hostnameZodModel });
export type DomainCreateModel = z.infer<typeof domainCreateZodModel>;

/**
 * Whether Cloudflare's free edge certificate covers a hostname, so its proxy can serve it: in a full setup zone it
 * covers the zone's own name and one level below it, wherever the Domain added in that zone sits. Nothing counts
 * as covered until the zone's name is known.
 */
export function cloudflareCovers(hostname: string, zoneName: string | null | undefined): boolean {
    if (!zoneName) return false;
    if (hostname === zoneName) return true;
    return hostname.endsWith(`.${zoneName}`) && !hostname.slice(0, -(zoneName.length + 1)).includes(".");
}

export type DnsAnswer = { type: "A" | "AAAA" | "CNAME"; value: string };

/** What DNS shows, as a person would write the records: "CNAME old.example.net" or "A 203.0.113.9, 203.0.113.10". */
export function describeDnsAnswers(answers: DnsAnswer[]): string {
    const types = [...new Set(answers.map(({ type }) => type))];
    return types
        .map(
            (type) => `${type} ${answers.flatMap((answer) => (answer.type === type ? [answer.value] : [])).join(", ")}`,
        )
        .join(" and ");
}

/**
 * A DNS record the customer adds for a domain, and what public DNS shows for it. CERTIFICATE lets
 * Fastploy answer certificate challenges and proves the domain is theirs; TRAFFIC sends one hostname, or as
 * the wildcard every hostname below the domain, to a Compute's Servers. PROPAGATING: the domain's own
 * nameservers hold the record, and public DNS shows it once it stops remembering the name as missing,
 * usually within minutes.
 */
export type DomainDnsRecord = {
    purpose: "CERTIFICATE" | "TRAFFIC";
    type: "A" | "CNAME";
    name: string;
    /** One value per record: a Compute with several Servers gets one A record per address. */
    value: string;
    state: "FOUND" | "PROXIED" | "MISSING" | "MISMATCH" | "PROPAGATING";
    /** What public DNS returns for the name: its CNAME when it has one, otherwise its addresses. */
    found?: DnsAnswer[];
};
