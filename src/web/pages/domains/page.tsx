import { domainContracts } from "@/shared/contracts/app/domains";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { AddDomainDialog } from "./add-domain-dialog";
import { AddFromCloudflare } from "./add-from-cloudflare-dialog";
import { domainState } from "./domain-status.utils";
import { DomainsList } from "./domains-list";

const SETTLED = new Set(["CONNECTED", "CLOUDFLARE_REFUSED"]);

/** The Organization's Domains, for those who manage them; No access for anyone else. */
export default function DomainsPage() {
    const { permissions } = usePermissions();
    if (permissions && !permissions.can.manageDomains) return <NoAccess />;
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Domains", url: "/domains" }]} />
            <Domains />
        </PageShell>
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
    return (
        <>
            <PageHeader
                title="Domains"
                description="Use your own domains for your Apps."
                actions={
                    list.data && (
                        <>
                            {list.data.offerCloudflare && <AddFromCloudflare offer={list.data.offerCloudflare} />}
                            <AddDomainDialog />
                        </>
                    )
                }
            />
            {list.data ? (
                <DomainsList
                    domains={checked.data ?? list.data.domains}
                    builtIn={list.data.builtIn}
                    computes={list.data.computes}
                    offerCloudflare={list.data.offerCloudflare}
                />
            ) : list.error ? (
                <ErrorBlock presentation={presentFailure(list.error)} />
            ) : (
                <Skeleton className="h-40 w-full" />
            )}
        </>
    );
}
