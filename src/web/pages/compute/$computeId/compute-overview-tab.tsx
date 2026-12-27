import {
    IconAlertCircleFilled,
    IconAlertTriangleFilled,
    IconCirclePlusFilled,
    IconInfoCircleFilled,
    IconShieldCheckFilled,
} from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import type { computeContracts } from "@/shared/contracts/app/compute";
import EmptyState from "@/web/components/custom/empty-state";
import { AlertDismiss } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useDismissed } from "@/web/lib/hooks/use-dismissed";
import { cn } from "@/web/lib/utils/utils";
import { failover, type UsageLevels } from "../compute-view.utils";
import { useServerParam } from "../use-server-param";
import ComputeServers from "./compute-servers";

type ComputePage = OutputOf<typeof computeContracts.getCompute>;

/**
 * One line over the Servers when failover is missing or used up: what happens, and the way to fix it. A Compute of
 * one Server says "No failover" for good, so the person may dismiss that advice; a Server down always shows.
 */
function FailoverNotice({ page }: { page: ComputePage }) {
    const servers = page.servers ?? [];
    const down = servers.filter(({ connected }) => !connected);
    const [dismissed, dismiss] = useDismissed(`no-failover:${page.compute.id}`);
    if (servers.length !== 1 && down.length === 0) return null;
    const advice = down.length === 0;
    if (advice && dismissed) return null;
    const { tone, text, detail } = failover(servers);
    return (
        <div className={cn("cp-notice", tone === "danger" && "danger")}>
            {tone === "danger" ? (
                <IconAlertCircleFilled aria-hidden="true" />
            ) : (
                <IconInfoCircleFilled aria-hidden="true" />
            )}
            <div className="grow">
                <div className="what">{down.length > 0 ? text : "No failover"}</div>
                <div className="next">{detail}</div>
            </div>
            {servers.length === 1 && (
                <Button size="sm" variant="outline" asChild>
                    <Link href={`/compute/add?compute=${page.compute.id}`}>
                        <IconCirclePlusFilled aria-hidden="true" />
                        Add a Server for failover
                    </Link>
                </Button>
            )}
            {advice && <AlertDismiss onDismiss={dismiss} />}
        </div>
    );
}

/** The failover line's mark: a shield while it holds, a warning while it is used up, an alert with nothing up. */
function FailoverMark({ tone }: { tone: ReturnType<typeof failover>["tone"] }) {
    if (tone === "danger") return <IconAlertCircleFilled aria-hidden="true" className="text-danger-text" />;
    if (tone === "warn") return <IconAlertTriangleFilled aria-hidden="true" className="text-warn-text" />;
    return <IconShieldCheckFilled aria-hidden="true" className="text-ok-text" />;
}

/** The Compute's Overview tab: its Servers, each a column that opens its details, and what losing one would do. */
export default function ComputeOverviewTab({ page, levels }: { page: ComputePage; levels: UsageLevels }) {
    const [openServer, setOpenServer] = useServerParam();
    if (!page.servers) {
        // Only a Compute being removed answers without its Servers.
        return (
            <EmptyState
                size="sm"
                title="Removing this Compute"
                description="Its Servers are being cleaned and removed."
            />
        );
    }
    const { tone, text, detail } = failover(page.servers, page.shortestRoom);
    return (
        <>
            <FailoverNotice page={page} />
            <section aria-labelledby="compute-servers">
                <div className="cp-res-head">
                    <h2 id="compute-servers">Servers</h2>
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <button type="button" className="help-dot" aria-label="About the Servers">
                                <IconInfoCircleFilled aria-hidden="true" />
                            </button>
                        </TooltipTrigger>
                        <TooltipContent>
                            Click a Server for its details
                            <span className="tip-sub">
                                Fastploy spreads each App's Replicas over different Servers.
                            </span>
                        </TooltipContent>
                    </Tooltip>
                </div>
                {page.servers.length === 0 && page.lifecycleNodes.length === 0 ? (
                    <EmptyState size="sm" title="No Servers yet" description="Add a Server to run Apps on." />
                ) : (
                    <ComputeServers
                        computeId={page.compute.id}
                        computeName={page.compute.name}
                        servers={page.servers}
                        lifecycleNodes={page.lifecycleNodes}
                        levels={levels}
                        openServer={openServer}
                        onOpenServer={setOpenServer}
                    />
                )}
                {page.servers.length > 1 && (
                    <div className="cp-res-cap">
                        <span className="cap-main">
                            <FailoverMark tone={tone} />
                            <span className="what">
                                {text}: {detail}
                            </span>
                        </span>
                    </div>
                )}
            </section>
        </>
    );
}
