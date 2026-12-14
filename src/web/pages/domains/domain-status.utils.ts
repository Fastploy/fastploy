import type { DomainRow } from "@/shared/contracts/app/domains";
import type { DomainBadgeStatus } from "@/shared/status/registry";

/** How the Domains page offers Cloudflare for a domain whose records are kept by hand. */
export type CloudflareOffer = "connect" | "add";

/** A proxied App domain hides the Server address on purpose, so it counts as connected. */
function isConnected(state: DomainRow["records"][number]["state"]) {
    return state === "FOUND" || state === "PROXIED";
}

/** What the domain's one badge says; Setting up is how the badge words a Cloudflare domain that is waiting. */
type DomainState = Exclude<DomainBadgeStatus, "SETTING_UP">;

/**
 * Connected once Fastploy verified the domain and its records are in place. The wildcard can be left out when
 * every App domain already answers through a record of its own.
 */
export function domainState(domain: DomainRow): DomainState {
    // Whatever its records show, Fastploy can't keep them while Cloudflare refuses the connection that writes them.
    if (domain.cloudflare?.refused) return "CLOUDFLARE_REFUSED";
    if (domain.checking) return "CHECKING";
    if (domain.dnsError) return "UNCHECKED";
    // Fastploy clears a managed domain's message once its records are written and point at a Server, so one left means
    // they are not.
    if (domain.cloudflare && domain.statusMessage) return domain.cloudflare.retrying ? "RETRYING" : "ATTENTION";
    const appDomainsLive = domain.appDomains.length > 0 && domain.appDomains.every(({ status }) => status === "ACTIVE");
    const recordsInPlace = domain.records.every(
        (record) =>
            isConnected(record.state) ||
            (appDomainsLive && record.purpose === "TRAFFIC" && record.name.startsWith("*.")),
    );
    if (!recordsInPlace) return "WAITING";
    return domain.status === "VERIFIED" ? "CONNECTED" : "VERIFYING";
}
