import { IconWorldFilled as WorldIcon } from "@tabler/icons-react";
import type { DomainRow } from "@/shared/contracts/app/domains";
import { describeStatus, type StatusObject } from "@/shared/status/registry";
import { CloudflareLogo } from "@/web/components/custom/provider-logos";
import { Link } from "@/web/components/ui/link";
import { Loader } from "@/web/components/ui/loader";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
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

/** How the design draws a status: a dot in a tone, a loader while work runs, or a warn chip that asks for a task. */
type Look = "ok" | "warn" | "danger" | "accent" | "off" | "busy" | "chip";

const DOMAIN_LOOK: Record<string, Look> = {
    CONNECTED: "ok",
    CHECKING: "busy",
    VERIFYING: "busy",
    SETTING_UP: "busy",
    RETRYING: "busy",
    WAITING: "chip",
    UNCHECKED: "warn",
    ATTENTION: "warn",
    CLOUDFLARE_REFUSED: "warn",
};

const APP_DOMAIN_LOOK: Record<string, Look> = {
    ACTIVE: "ok",
    ISSUING_CERTIFICATE: "busy",
    STARTING: "busy",
    WAITING_FOR_DEPLOYMENT: "accent",
    PENDING_VERIFICATION: "warn",
    PENDING_DNS: "warn",
    APP_STOPPED: "off",
    ERROR: "danger",
};

/** A status in the registry's word, drawn as the design draws it, with what it means on hover. */
function StatusWordOf({ object, status, look }: { object: StatusObject; status: string; look: Look }) {
    const { label, description } = describeStatus(object, status);
    const word =
        look === "chip" ? (
            <span className="chip chip-warn">{label}</span>
        ) : (
            <span className={cn("status", look === "danger" && "danger-text")}>
                {look === "busy" ? (
                    <Loader size="sm" tone="accent" />
                ) : (
                    <span className={cn("dot", look)} aria-hidden />
                )}
                {label}
            </span>
        );
    if (!description) return word;
    return (
        <Tooltip>
            <TooltipTrigger asChild>{word}</TooltipTrigger>
            <TooltipContent>{description}</TooltipContent>
        </Tooltip>
    );
}

/** The domain's one status word. Its App domains that wait on the domain show the same word. */
export function DomainStateBadge({ domain }: { domain: DomainRow }) {
    const state = domainState(domain);
    // Fastploy writes a Cloudflare domain's records itself, so it is setting up rather than waiting on someone.
    const status = state === "WAITING" && domain.cloudflare ? "SETTING_UP" : state;
    return <StatusWordOf object="domain" status={status} look={DOMAIN_LOOK[status] ?? "off"} />;
}

/** An App domain's status word. */
export function AppDomainStatus({ status }: { status: string }) {
    return <StatusWordOf object="appDomain" status={status} look={APP_DOMAIN_LOOK[status] ?? "off"} />;
}
