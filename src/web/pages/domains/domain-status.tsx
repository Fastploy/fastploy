import { IconWorld as WorldIcon } from "@tabler/icons-react";
import type { DomainRow } from "@/shared/contracts/app/domains";
import { CloudflareLogo } from "@/web/components/custom/cloudflare-logo";
import { Link } from "@/web/components/ui/link";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { cn } from "@/web/lib/utils/utils";
import { domainState } from "./domain-status.utils";

export const CLOUDFLARE_REFUSED_MESSAGE =
    "Cloudflare refuses the connection that writes this domain's records, so Fastploy can't change them.";

/** Where a refused Cloudflare connection is fixed: Integrations, where it is connected again. */
export function ReconnectCloudflareLink({ className }: { className?: string }) {
    return (
        <Link
            href="/settings/integrations"
            className={cn("text-copy-13 text-warning hover:underline", className)}
            // In a list row that opens the domain, the link opens Integrations instead.
            onClick={(event) => event.stopPropagation()}
        >
            Connect Cloudflare again
        </Link>
    );
}

/** A domain in Cloudflare, managed or proxied, carries Cloudflare's mark. */
export function ProviderMark({ domain, className }: { domain: DomainRow; className?: string }) {
    if (domain.cloudflare || domain.records.some(({ state }) => state === "PROXIED"))
        return <CloudflareLogo alt="Through Cloudflare" className={cn("h-auto w-4 shrink-0", className)} />;
    return <WorldIcon aria-hidden className={cn("size-4 shrink-0 text-muted-foreground", className)} />;
}

/** The domain's one status word. Its App domains that wait on the domain show the same badge. */
export function DomainStateBadge({ domain }: { domain: DomainRow }) {
    const state = domainState(domain);
    // Fastploy writes a Cloudflare domain's records itself, so it is setting up rather than waiting on someone.
    return <StatusBadge object="domain" status={state === "WAITING" && domain.cloudflare ? "SETTING_UP" : state} />;
}
