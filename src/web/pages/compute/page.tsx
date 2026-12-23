import { IconCirclePlusFilled } from "@tabler/icons-react";
import { keepPreviousData, useQueries } from "@tanstack/react-query";
import { computeContracts } from "@/shared/contracts/app/compute";
import { describeStatus } from "@/shared/status/registry";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Skeleton } from "@/web/components/ui/skeleton";
import { useApiContext } from "@/web/lib/api/api-provider";
import { apiQuery } from "@/web/lib/api/api-queries";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import ComputeOverview, { type ComputePage, FleetLine } from "./compute-overview";
import { useUsageLevels } from "./use-usage-levels";

/** While a Compute sets up or is removed, the list is read again this often; both finish within minutes. */
const SETTLING_REFRESH_MS = 5_000;
/**
 * A connected Compute's Server going quiet, or filling up, shows within this on the list; its own page reads more
 * often. Each read takes the Compute's Projects, Volumes and live usage, so the list asks less.
 */
const SERVERS_REFRESH_MS = 30_000;

/** The Organization's Computes, for owners and admins; No access for anyone else. */
export default function ComputeListPage() {
    const { permissions } = usePermissions();
    if (permissions && !permissions.can.manageCompute) return <NoAccess />;
    return (
        <div className="compute">
            <BreadcrumbSetter items={[{ name: "Compute", url: "/compute" }]} />
            <Computes />
        </div>
    );
}

/**
 * Each Compute's page, the read its own page makes, for its Servers, Projects and usage. Only a connected Compute's
 * Servers change on their own; one setting up or being removed is read again with the list, as its status moves.
 */
function useComputePages(computes: { id: string; status: string }[]) {
    const { client } = useApiContext();
    return useQueries({
        queries: computes.map(({ id: computeId, status }) => ({
            ...apiQuery(client, computeContracts.getCompute, { params: { computeId } }),
            placeholderData: keepPreviousData,
            refetchInterval: status === "READY" ? SERVERS_REFRESH_MS : (false as const),
        })),
        combine: (results) => {
            const pages = new Map<string, ComputePage>();
            for (const { data } of results) if (data) pages.set(data.compute.id, data);
            return pages;
        },
    });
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
    const pages = useComputePages(list.data ?? []);
    const levels = useUsageLevels();
    const computes = list.data;
    return (
        <>
            <div className="page-head">
                <div className="min-w-0">
                    <h1>Compute</h1>
                    <p className="sub">
                        {computes ? <FleetLine computes={computes} pages={pages} levels={levels} /> : " "}
                    </p>
                </div>
                {computes && computes.length > 0 && (
                    <div className="actions">
                        <Button asChild>
                            <Link href="/compute/add">
                                <IconCirclePlusFilled aria-hidden="true" />
                                Add Server
                            </Link>
                        </Button>
                    </div>
                )}
            </div>
            {computes ? (
                <ComputeOverview computes={computes} pages={pages} levels={levels} />
            ) : list.error ? (
                <ErrorBlock presentation={presentFailure(list.error)} onRetry={list.refetch} />
            ) : (
                <ListSkeleton />
            )}
        </>
    );
}

/** A Compute's head and three Server rows, at their own heights, while the list loads. */
function ListSkeleton() {
    return (
        <div role="status" aria-label="Loading Compute">
            <div className="cp-cmp-head">
                <Skeleton className="mark lg" />
                <div className="grow flex flex-col gap-2">
                    <Skeleton className="h-3.5 w-30" />
                    <Skeleton className="h-3 w-55" />
                </div>
            </div>
            <div className="list-group">
                <Skeleton className="cp-skel-line" />
                <Skeleton className="cp-skel-line opacity-70" />
                <Skeleton className="cp-skel-line opacity-45" />
            </div>
        </div>
    );
}
