import { IconWorld as WorldIcon } from "@tabler/icons-react";
import { useState } from "react";
import type { AppDomainRow, BuiltInDomainRow, DomainRow } from "@/shared/contracts/app/domains";
import EmptyState from "@/web/components/custom/empty-state";
import FastployLogo from "@/web/components/custom/fastploy-logo";
import { PageSection } from "@/web/components/custom/page-header";
import { SimpleDataTable } from "@/web/components/custom/simple-data-table";
import { LIST_ROW_LINK, ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { Sheet } from "@/web/components/ui/sheet";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { cn } from "@/web/lib/utils/utils";
import { BuiltInDomainSheet, DomainSheet } from "./domain-sheet";
import { DomainStateBadge, ProviderMark, ReconnectCloudflareLink } from "./domain-status";
import type { CloudflareOffer } from "./domain-status.utils";

type Compute = { id: string; name: string };

/** The open domain lives in `?domain=`, so a link or a newly added domain opens its sheet. */
const DOMAIN_PARAM = "domain";

export function DomainsList({
    domains,
    builtIn = [],
    computes,
    offerCloudflare,
}: {
    domains: DomainRow[];
    builtIn?: BuiltInDomainRow[];
    computes: Compute[];
    /**
     * How a domain at another DNS provider can have Fastploy write its records: connect Cloudflare, or add the
     * Cloudflare account that holds it beside those connected. Nothing on a platform without Cloudflare.
     */
    offerCloudflare?: CloudflareOffer | null;
}) {
    const selection = useSelection();
    const computeName = (id: string | null) => computes.find((compute) => compute.id === id)?.name;
    const domain = domains.find(({ id }) => id === selection.id);
    const builtInDomain = builtIn.find(({ name }) => name === selection.id);
    return (
        <>
            {domains.length === 0 ? (
                <EmptyState icon={WorldIcon} title="No domains yet" />
            ) : (
                <SimpleDataTable
                    tableIdentifier="domains"
                    data={domains}
                    onItemClick={(item) => selection.open(item.id)}
                    columns={[
                        ["name", "Domain", true, (item) => <DomainName domain={item} />],
                        ["status", "Status", true, (item) => <DomainStatusCell domain={item} />],
                        [
                            "computeId",
                            "Every subdomain",
                            true,
                            (item) => computeName(item.computeId) ?? <span className="text-tertiary">Off</span>,
                        ],
                        [
                            "appDomains",
                            "App domains",
                            true,
                            (item) => <AppDomainsSummary appDomains={item.appDomains} />,
                        ],
                    ]}
                />
            )}
            {builtIn.length > 0 && (
                <PageSection title="Built in">
                    <ListRowGroup>
                        {builtIn.map((item) => (
                            <ListRow key={item.name} interactive className="relative">
                                <FastployLogo className="size-4 shrink-0" />
                                <button
                                    type="button"
                                    className={cn(LIST_ROW_LINK, "min-w-0 flex-1 truncate text-left text-copy-13")}
                                    title={item.name}
                                    onClick={() => selection.open(item.name)}
                                >
                                    {item.name}
                                </button>
                                <span className="hidden text-copy-13 text-muted-foreground md:inline">
                                    {computeName(item.computeId)}
                                </span>
                                <AppDomainsSummary appDomains={item.appDomains} />
                            </ListRow>
                        ))}
                    </ListRowGroup>
                </PageSection>
            )}
            <Sheet open={selection.isOpen && Boolean(domain ?? builtInDomain)} onOpenChange={selection.setOpen}>
                {domain && <DomainSheet domain={domain} computes={computes} offerCloudflare={offerCloudflare} />}
                {builtInDomain && (
                    <BuiltInDomainSheet domain={builtInDomain} computeName={computeName(builtInDomain.computeId)} />
                )}
            </Sheet>
        </>
    );
}

/**
 * Which domain's sheet is open. The sheet keeps its domain while it slides away, and follows `?domain=` when
 * something else sets it, such as the add dialog.
 */
function useSelection() {
    const param = useSearchParams().get(DOMAIN_PARAM);
    const [id, setId] = useState(param);
    const [isOpen, setIsOpen] = useState(Boolean(param));
    const [seenParam, setSeenParam] = useState(param);
    if (param !== seenParam) {
        setSeenParam(param);
        if (param) {
            setId(param);
            setIsOpen(true);
        }
    }
    const writeParam = (value: string | null) =>
        window.history.replaceState(
            null,
            "",
            value ? `?${new URLSearchParams({ [DOMAIN_PARAM]: value })}` : window.location.pathname,
        );
    return {
        id,
        isOpen,
        open: (value: string) => {
            setId(value);
            setIsOpen(true);
            writeParam(value);
        },
        setOpen: (open: boolean) => {
            setIsOpen(open);
            if (!open) writeParam(null);
        },
    };
}

/** The domain's status, and where to fix it when that is somewhere else. */
function DomainStatusCell({ domain }: { domain: DomainRow }) {
    if (!domain.cloudflare?.refused) return <DomainStateBadge domain={domain} />;
    return (
        <span className="flex flex-col items-start gap-1">
            <DomainStateBadge domain={domain} />
            <ReconnectCloudflareLink />
        </span>
    );
}

function DomainName({ domain }: { domain: DomainRow }) {
    return (
        <span className="flex min-w-0 items-center gap-3">
            <ProviderMark domain={domain} />
            <span className="truncate text-foreground" title={domain.name}>
                {domain.name}
            </span>
        </span>
    );
}

/** How many App domains a domain carries, and how many of them are not live. */
function AppDomainsSummary({ appDomains }: { appDomains: AppDomainRow[] }) {
    if (appDomains.length === 0) return <span className="text-copy-13 text-tertiary">None</span>;
    const failed = appDomains.filter(({ status }) => status === "ERROR").length;
    const live = appDomains.filter(({ status }) => status === "ACTIVE").length;
    if (failed > 0) return <span className="text-copy-13 text-warning tabular-nums">{failed} need attention</span>;
    if (live < appDomains.length)
        return (
            <span className="text-copy-13 text-muted-foreground tabular-nums">
                {live} of {appDomains.length} live
            </span>
        );
    return <span className="text-copy-13 text-muted-foreground tabular-nums">{live} live</span>;
}
