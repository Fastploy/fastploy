import {
    IconAlertCircleFilled,
    IconAlertTriangleFilled,
    IconDotsFilled,
    IconRefresh,
    IconServer2Filled,
    IconSitemapFilled,
    IconTrashFilled,
} from "@tabler/icons-react";
import type { ReactNode } from "react";
import type { AppDomainRow, BuiltInDomainRow, DomainRow } from "@/shared/contracts/app/domains";
import { alertKindLabels } from "@/shared/model/alert.model";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { MoreRows } from "@/web/components/custom/list-limit";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK } from "@/web/components/ui/list-row";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { Actions } from "@/web/lib/utils/actions.utils";
import { cn } from "@/web/lib/utils/utils";
import { AppDomainLine } from "./app-domain-row";
import { useCheckDns, useDeleteDomain } from "./domain-actions";
import { CLOUDFLARE_REFUSED_MESSAGE, DomainStateBadge, ProviderMark, ReconnectCloudflareLink } from "./domain-status";
import { appDomainsSummary, canCheckDns, domainState, recordsToAdd } from "./domain-status.utils";
import type { CertificateAlert, Place } from "./domains-view.utils";

type Shared = {
    places: ReadonlyMap<string, Place>;
    computeName: (id: string | null) => string | undefined;
    alerts: readonly CertificateAlert[];
    /** Many domains fold each one's App domains after the first few. */
    fold: boolean;
    onOpen: () => void;
};

/**
 * One Domain: its head row (name and status, where every subdomain goes, how its App domains stand, and what to do),
 * what it still asks for, and its App domains.
 */
export function DomainGroup({ domain, places, computeName, alerts, fold, onOpen }: Shared & { domain: DomainRow }) {
    const state = domainState(domain);
    const checkable = canCheckDns(state);
    const summary = appDomainsSummary(domain.appDomains);
    const compute = computeName(domain.computeId);
    // A Compute being removed is gone from the list, so its name is unknown; the Domain still serves every subdomain.
    const serves = domain.computeId === null ? "Each App's Compute" : (compute ?? "A Compute being removed");
    return (
        <li className="list-group dom-group">
            <div className={cn("row dom-head", checkable && "checkable")}>
                <span className="dom-name">
                    <ProviderMark domain={domain} />
                    <button
                        type="button"
                        className={cn(LIST_ROW_LINK, "truncate font-mono focus-visible:focus-ring")}
                        title={domain.name}
                        onClick={onOpen}
                    >
                        {domain.name}
                    </button>
                    <DomainStateBadge domain={domain} />
                </span>
                <span className="dom-meta">
                    <Hint
                        tip={
                            domain.computeId === null
                                ? "Only the hostnames your Apps use are served, each on its App's Compute"
                                : `Every name under ${domain.name} reaches ${compute ?? "a Compute being removed"}`
                        }
                    >
                        {serves}
                    </Hint>
                    <span className={cn("dom-sum", summary.attention && "attn")}>{summary.text}</span>
                </span>
                <DomainActions domain={domain} checkable={checkable} onOpen={onOpen} />
            </div>
            <DomainTask domain={domain} state={state} onOpen={onOpen} />
            <AppDomainRows
                alerts={alerts}
                appDomains={domain.appDomains}
                places={places}
                fold={fold}
                noun="App domains"
                none="No App domains yet. Add one from an App's Networking settings."
            />
        </li>
    );
}

/** A Compute's built-in domain: Fastploy runs its DNS and certificates, so it lists its generated domains only. */
export function BuiltInGroup({
    domain,
    places,
    computeName,
    alerts,
    fold,
    onOpen,
}: Shared & { domain: BuiltInDomainRow }) {
    const count = domain.appDomains.length;
    const summary = appDomainsSummary(domain.appDomains);
    return (
        <li className="list-group dom-group">
            <div className="row dom-head">
                <span className="dom-name">
                    <FastployLogo className="size-4 shrink-0" />
                    <button
                        type="button"
                        className={cn(LIST_ROW_LINK, "truncate font-mono focus-visible:focus-ring")}
                        title={domain.name}
                        onClick={onOpen}
                    >
                        {domain.name}
                    </button>
                </span>
                <span className="dom-meta">
                    <span className="dom-comp">
                        <IconServer2Filled aria-hidden />
                        {computeName(domain.computeId)}
                    </span>
                    <span className={cn("dom-sum", summary.attention && "attn")}>
                        {summary.attention ? summary.text : `${count} generated`}
                    </span>
                </span>
                <span className="dom-acts" />
            </div>
            <AppDomainRows
                alerts={alerts}
                appDomains={domain.appDomains}
                places={places}
                fold={fold}
                noun="generated domains"
                none="No generated domains yet. Each web App on this Compute gets one."
            />
        </li>
    );
}

/** A domain's certificate Alerts, then its App domains, folded after five when the list is long. */
function AppDomainRows({
    alerts,
    appDomains,
    places,
    fold,
    noun,
    none,
}: {
    alerts: readonly CertificateAlert[];
    appDomains: AppDomainRow[];
    places: ReadonlyMap<string, Place>;
    fold: boolean;
    noun: string;
    none: string;
}) {
    const rows = appDomains.map((appDomain) => (
        <AppDomainLine key={appDomain.id} appDomain={appDomain} place={places.get(appDomain.app.environmentId)} />
    ));
    return (
        <>
            {alerts.map((alert) => (
                <CertificateNote key={alert.id} alert={alert} />
            ))}
            {rows.length === 0 ? (
                <p className="dom-none-yet">{none}</p>
            ) : fold ? (
                <MoreRows rows={rows} limit={5} noun={noun} />
            ) : (
                rows
            )}
        </>
    );
}

/**
 * Which Compute serves the Domain, with what that means on hover. The name is not a control keyboard focus reaches,
 * so the help is also in its text for screen readers.
 */
function Hint({ tip, children }: { tip: string; children: ReactNode }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="dom-comp">
                    <IconServer2Filled aria-hidden />
                    {children}
                    <span className="sr-only">: {tip}</span>
                </span>
            </TooltipTrigger>
            <TooltipContent>{tip}</TooltipContent>
        </Tooltip>
    );
}

/** Check DNS stays in sight while it can help; DNS records and the menu show on hover. */
function DomainActions({ domain, checkable, onOpen }: { domain: DomainRow; checkable: boolean; onOpen: () => void }) {
    const { checking, check } = useCheckDns(domain);
    const remove = useDeleteDomain(domain);
    return (
        <span className="dom-acts">
            {checkable && (
                <Button size="xs" variant="outline" className="dom-check" onClick={check} disabled={checking}>
                    <IconRefresh aria-hidden /> {checking ? "Checking…" : "Check DNS"}
                </Button>
            )}
            <span className="row-actions">
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="ghost"
                            size="icon"
                            className="xs dom-records"
                            aria-label={`DNS records of ${domain.name}`}
                            onClick={onOpen}
                        >
                            <IconSitemapFilled />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent>DNS records</TooltipContent>
                </Tooltip>
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" className="xs" aria-label={`More for ${domain.name}`}>
                            <IconDotsFilled />
                        </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={onOpen}>
                            <IconSitemapFilled />
                            DNS records
                        </DropdownMenuItem>
                        {checkable && (
                            <DropdownMenuItem onSelect={check} disabled={checking}>
                                <IconRefresh />
                                Check DNS
                            </DropdownMenuItem>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem tone="destructive" onSelect={Actions.handler(remove)}>
                            <IconTrashFilled />
                            Delete domain
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            </span>
        </span>
    );
}

/**
 * What a domain that is not connected asks for, under its head: records still to add at its provider, Cloudflare
 * connected again, or the reason Fastploy gave. A Cloudflare domain that is setting up asks for nothing.
 */
function DomainTask({ domain, state, onOpen }: { domain: DomainRow; state: string; onOpen: () => void }) {
    if (state === "CLOUDFLARE_REFUSED")
        return (
            <p className="dom-task">
                <IconAlertTriangleFilled aria-hidden />
                <span>{CLOUDFLARE_REFUSED_MESSAGE}</span>
                <ReconnectCloudflareLink className="dom-task-link" />
            </p>
        );
    const reason = state === "UNCHECKED" ? domain.dnsError : state === "ATTENTION" ? domain.statusMessage : null;
    if (reason)
        return (
            <p className="dom-task">
                <IconAlertTriangleFilled aria-hidden />
                <span>{reason.split("\n")[0]}</span>
            </p>
        );
    if (state !== "WAITING" || domain.cloudflare) return null;
    const { missing, needed } = recordsToAdd(domain);
    return (
        <p className="dom-task">
            <IconAlertTriangleFilled aria-hidden />
            <span>
                {missing} of {needed} {needed === 1 ? "record" : "records"} not in place at your DNS provider
            </span>
            <Button size="xs" variant="outline" className="dom-task-link" onClick={onOpen}>
                <IconSitemapFilled aria-hidden /> DNS records
            </Button>
        </p>
    );
}

/** An open certificate Alert of this domain, in the Alert's own words; the Alerts page has the rest. */
function CertificateNote({ alert }: { alert: CertificateAlert }) {
    const failed = alert.kind === "CERTIFICATE_FAILED";
    return (
        <p className={cn("dom-task", failed && "danger")}>
            {failed ? <IconAlertCircleFilled aria-hidden /> : <IconAlertTriangleFilled aria-hidden />}
            <span className="min-w-0">
                <span className="font-medium text-ink">{alertKindLabels[alert.kind]}.</span>{" "}
                {alert.detail.split("\n")[0]}
            </span>
            <Link href="/alerts" className="dom-task-link link">
                Alerts
            </Link>
        </p>
    );
}
