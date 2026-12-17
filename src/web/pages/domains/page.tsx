import { useMemo } from "react";
import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { type DomainRow, domainContracts } from "@/shared/contracts/app/domains";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { CloudflareLogo } from "@/web/components/custom/cloudflare-logo";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useAlerts } from "@/web/lib/hooks/use-alerts";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { AddDomainDialog } from "./add-domain-dialog";
import { AddFromCloudflare } from "./add-from-cloudflare-dialog";
import { type CloudflareOffer, domainState } from "./domain-status.utils";
import { DomainsList } from "./domains-list";
import { certificateAlertsByEntry, placesOf } from "./domains-view.utils";

const SETTLED = new Set(["CONNECTED", "CLOUDFLARE_REFUSED"]);
/** Not connected yet: the domain waits on its records or its verification. */
const NOT_CONNECTED = new Set(["WAITING", "VERIFYING", "UNCHECKED"]);
const CRUMBS = [{ name: "Domains", url: "/domains" }];
const SKELETON_GROUPS = [
    ["a1", "a2", "a3"],
    ["b1", "b2"],
];

/** The Organization's Domains, for those who manage them; No access for anyone else. */
export default function DomainsPage() {
    const { permissions } = usePermissions();
    if (permissions && !permissions.can.manageDomains) return <NoAccess />;
    return (
        <div className="domains">
            <BreadcrumbSetter items={CRUMBS} />
            <Domains />
        </div>
    );
}

function Domains() {
    const list = useApiQuery(domainContracts.listDomains);
    // Reading each domain's DNS and Cloudflare SSL mode takes up to a second; the list shows at once. Verification,
    // records and App domains settle on their own, so the records are read again until they have. A refused
    // Cloudflare connection settles only once someone connects it again, so it doesn't keep the page asking.
    const checked = useApiQuery(
        domainContracts.checkDomains,
        {},
        {
            refetchInterval: ({ state }) =>
                state.data?.some((domain) => !SETTLED.has(domainState(domain))) ? 15_000 : false,
        },
    );
    // Each App domain names its App's Project and Environment, and certificate Alerts show on their domain. Both
    // read before the list shows, so nothing moves in after it.
    const projects = useApiQuery(appContracts.listProjects);
    const alerts = useAlerts();
    const places = useMemo(() => placesOf(projects.data?.projects ?? []), [projects.data]);
    const certificateAlerts = useMemo(() => certificateAlertsByEntry(alerts.data ?? []), [alerts.data]);
    const listing = list.data && !projects.isPending && !alerts.isPending ? list.data : undefined;
    const domains = checked.data ?? listing?.domains ?? [];
    return (
        <>
            <DomainsHead listing={listing} domains={domains} failed={Boolean(list.error)} />
            {listing && projects.error && (
                <ProjectsUnread retrying={projects.isFetching} onRetry={() => void projects.refetch()} />
            )}
            {listing ? (
                <DomainsList
                    domains={domains}
                    builtIn={listing.builtIn}
                    computes={listing.computes}
                    offerCloudflare={listing.offerCloudflare}
                    places={places}
                    alerts={certificateAlerts}
                />
            ) : list.error ? (
                <ErrorBlock presentation={presentFailure(list.error)} />
            ) : (
                <DomainsSkeleton />
            )}
        </>
    );
}

/** Without the Projects, App domains still list, but can't say which Project and Environment each App is in. */
function ProjectsUnread({ retrying, onRetry }: { retrying: boolean; onRetry: () => void }) {
    return (
        <Alert variant="warning" className="mb-4">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                <p>Fastploy couldn't load your Projects, so App domains don't say which Project they are in.</p>
                <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
                    {retrying ? "Trying again…" : "Try again"}
                </Button>
            </AlertDescription>
        </Alert>
    );
}

/**
 * The title, the line under it and the actions. The actions show with the list: a Cloudflare action that came later
 * would move them.
 */
function DomainsHead({
    listing,
    domains,
    failed,
}: {
    listing: OutputOf<typeof domainContracts.listDomains> | undefined;
    domains: DomainRow[];
    failed: boolean;
}) {
    return (
        <div className="page-head">
            <div className="min-w-0">
                <h1>Domains</h1>
                {listing ? (
                    <Summary
                        domains={domains}
                        builtIn={listing.builtIn.length > 0}
                        offerCloudflare={listing.offerCloudflare}
                    />
                ) : failed ? (
                    <p className="sub">Use your own domains for your Apps.</p>
                ) : (
                    <Skeleton className="mt-2 h-4 w-72 max-w-full" />
                )}
            </div>
            {(listing || failed) && (
                <div className="actions">
                    {listing?.offerCloudflare && <AddFromCloudflare offer={listing.offerCloudflare} />}
                    <AddDomainDialog />
                </div>
            )}
        </div>
    );
}

/**
 * The line under the title: how many Domains and App domains there are, how many are not connected yet or need
 * attention, and whether Cloudflare is connected. Without Domains, what every App has anyway.
 */
function Summary({
    domains,
    builtIn,
    offerCloudflare,
}: {
    domains: DomainRow[];
    builtIn: boolean;
    offerCloudflare: CloudflareOffer | null;
}) {
    const cloudflare = offerCloudflare === "add" && (
        <span className="inline-flex items-center gap-1" title="Fastploy writes the records of domains in its zones">
            <CloudflareLogo alt="" className="h-auto w-3.5" />
            Cloudflare connected
        </span>
    );
    if (domains.length === 0)
        return (
            <p className="sub">
                <span>
                    {builtIn ? "Every web App also has a generated domain" : "Use your own domains for your Apps."}
                </span>
                {cloudflare && <span className="sep-dot" />}
                {cloudflare}
            </p>
        );
    const appDomains = domains.reduce((sum, domain) => sum + domain.appDomains.length, 0);
    const states = domains.map(domainState);
    const waiting = states.filter((state) => NOT_CONNECTED.has(state)).length;
    const attention = states.filter((state) => state === "ATTENTION" || state === "CLOUDFLARE_REFUSED").length;
    return (
        <p className="sub">
            <span>{plural(domains.length, "Domain")}</span>
            <span className="sep-dot" />
            <span>{plural(appDomains, "App domain")}</span>
            {waiting > 0 && (
                <>
                    <span className="sep-dot" />
                    <span className="text-warn-text">{waiting} not connected yet</span>
                </>
            )}
            {attention > 0 && (
                <>
                    <span className="sep-dot" />
                    <span className="text-warn-text">
                        {attention} {attention === 1 ? "needs" : "need"} attention
                    </span>
                </>
            )}
            {cloudflare && <span className="sep-dot" />}
            {cloudflare}
        </p>
    );
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The list's shape while it loads: two domains with their App domains, row for row as they show. */
function DomainsSkeleton() {
    return (
        <div className="dom-list" role="status" aria-label="Loading domains">
            {SKELETON_GROUPS.map((rows) => (
                <div key={rows[0]} className="list-group dom-group" aria-hidden>
                    <div className="row dom-head">
                        <span className="dom-name">
                            <Skeleton className="size-4 rounded-full" />
                            <Skeleton className="h-3.5 w-40" />
                        </span>
                        <span className="dom-meta">
                            <Skeleton className="h-3 w-24" />
                            <Skeleton className="h-3 w-14" />
                        </span>
                        <span className="dom-acts" />
                    </div>
                    {rows.map((row) => (
                        <div key={row} className="row dom-ad">
                            <span className="dom-addr">
                                <Skeleton className="size-3.5" />
                                <Skeleton className="h-3 w-44" />
                            </span>
                            <span className="dom-to">
                                <Skeleton className="size-5" />
                                <Skeleton className="h-3 w-32" />
                            </span>
                            <span className="dom-st">
                                <Skeleton className="h-3 w-16" />
                            </span>
                        </div>
                    ))}
                </div>
            ))}
        </div>
    );
}
