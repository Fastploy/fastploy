import { computeContracts } from "@/shared/contracts/app/compute";
import { describeStatus } from "@/shared/status/registry";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { ConnectComputeDialog } from "./compute-dialogs";
import { fleetLine } from "./compute-list.utils";
import ComputeOverview from "./compute-overview";

/** While a Compute sets up or is removed, the list is read again this often; both finish within minutes. */
const SETTLING_REFRESH_MS = 5_000;

/** The Organization's Computes, for owners and admins; No access for anyone else. */
export default function ComputePage() {
    const { permissions } = usePermissions();
    if (permissions && !permissions.can.manageCompute) return <NoAccess />;
    return (
        <PageShell>
            <BreadcrumbSetter items={[{ name: "Compute", url: "/compute" }]} />
            <Computes />
        </PageShell>
    );
}

function Computes() {
    // An unreachable Compute needs its Agent back or a reconnect, which may never come, so it is not read again for;
    // like the badge, it is not busy.
    const list = useApiQuery(
        computeContracts.listComputes,
        {},
        {
            refetchInterval: ({ state }) =>
                state.data?.some(({ status }) => describeStatus("compute", status).busy) ? SETTLING_REFRESH_MS : false,
        },
    );
    return (
        <>
            <PageHeader
                title="Compute"
                description={list.data ? fleetLine(list.data) : "Where your Apps run."}
                actions={list.data && list.data.length > 0 ? <ConnectComputeDialog /> : undefined}
            />
            {list.data ? (
                <ComputeOverview computeResources={list.data} />
            ) : list.error ? (
                <ErrorBlock presentation={presentFailure(list.error)} />
            ) : (
                <Skeleton className="h-40 w-full" />
            )}
        </>
    );
}
