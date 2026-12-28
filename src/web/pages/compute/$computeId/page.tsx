import { IconCirclePlusFilled, IconTrashFilled } from "@tabler/icons-react";
import { Fragment } from "react";
import type { OutputOf } from "@/shared/api/client";
import { computeContracts } from "@/shared/contracts/app/compute";
import { describeStatus } from "@/shared/status/registry";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { LearnMore } from "@/web/components/custom/learn-more";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { SettingRow, SettingRows } from "@/web/components/custom/setting-rows";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Skeleton } from "@/web/components/ui/skeleton";
import { TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { cn } from "@/web/lib/utils/utils";
import { failover, rollup, serverView, type UsageLevels } from "../compute-view.utils";
import { DecommissionProgress, DisconnectComputeDialog } from "../disconnect-compute-dialog";
import { FailoverTerm } from "../failover-term";
import { useUsageLevels } from "../use-usage-levels";
import BuildCapacitySettings from "./build-capacity-settings";
import ComputeDetailTabs from "./compute-detail-tabs";
import ComputeOverviewTab from "./compute-overview-tab";
import RegistryStorageSettings from "./registry-storage-settings";
import { useComputeSecurity } from "./security-queries";
import { ComputeSecurityTab } from "./security-tab";
import SystemUpdates from "./system-updates";

export default function ComputeDetailPage({ computeId }: { computeId: string }) {
    const { permissions } = usePermissions();
    if (permissions && !permissions.can.manageCompute) return <NoAccess />;
    return <ComputeDetail computeId={computeId} />;
}

type ComputePage = OutputOf<typeof computeContracts.getCompute>;

const COLUMNS = ["first", "second", "third"];

/** The head, the tabs and the Server columns while the Compute loads, at their sizes, so nothing moves. */
function LoadingPage() {
    return (
        <div role="status" aria-label="Loading the Compute">
            <div className="page-head">
                <div className="min-w-0">
                    <div className="cp-head-title">
                        <Skeleton className="mark lg" />
                        <Skeleton className="h-6 w-40" />
                    </div>
                    <div className="sub">
                        <Skeleton className="h-3.5 w-72 max-w-full" />
                    </div>
                </div>
            </div>
            <div className="cp-page-tabs">
                <Skeleton className="h-8 w-80 max-w-full" />
            </div>
            <div className="cp-res">
                {COLUMNS.map((column) => (
                    <Skeleton key={column} className="h-56" />
                ))}
            </div>
        </div>
    );
}

function ComputeDetail({ computeId }: { computeId: string }) {
    const page = useApiQuery(computeContracts.getCompute, { params: { computeId } });
    const levels = useUsageLevels();
    if (!page.data) {
        return (
            <div className="compute">
                <BreadcrumbSetter items={[{ name: "Compute", url: "/compute" }]} />
                {page.error ? (
                    <ErrorBlock
                        presentation={presentFailure(page.error, { thing: "Compute" })}
                        onRetry={page.refetch}
                    />
                ) : (
                    <LoadingPage />
                )}
            </div>
        );
    }
    const { compute, servers, environmentCount, projects } = page.data;
    const crumbs = (
        <BreadcrumbSetter
            items={[
                { name: "Compute", url: "/compute" },
                { name: compute.name, url: `/compute/${compute.id}` },
            ]}
        />
    );

    if (compute.status === "DECOMMISSIONING") {
        return (
            <div className="compute">
                {crumbs}
                <ComputeHead page={page.data} levels={levels} />
                <DecommissionProgress computeId={compute.id} computeName={compute.name} />
            </div>
        );
    }

    return (
        <div className="compute">
            {crumbs}
            <ComputeHead page={page.data} levels={levels} />
            <ComputeDetailTabs>
                <div className="cp-page-tabs">
                    <TabsList>
                        <TabsTrigger value="overview">Overview</TabsTrigger>
                        <TabsTrigger value="security">
                            Security <SecurityCount computeId={compute.id} />
                        </TabsTrigger>
                        <TabsTrigger value="updates">Updates</TabsTrigger>
                        <TabsTrigger value="settings">Settings</TabsTrigger>
                    </TabsList>
                </div>

                <TabsContent value="overview" className="mt-0">
                    <ComputeOverviewTab page={page.data} levels={levels} />
                </TabsContent>

                <TabsContent value="security" className="mt-0">
                    <ComputeSecurityTab computeId={compute.id} />
                </TabsContent>

                <TabsContent value="updates" className="mt-0">
                    <SystemUpdates computeId={compute.id} />
                </TabsContent>

                {/* Destructive actions live last, never on the tab people land on. */}
                <TabsContent value="settings" className="mt-0">
                    <SetSection
                        title="Builds"
                        description={
                            <>
                                Where builds run and what each one gets. An empty field takes the default.{" "}
                                <LearnMore href="/docs/builds" />
                            </>
                        }
                    >
                        <BuildCapacitySettings computeId={compute.id} servers={servers ?? []} />
                    </SetSection>
                    <SetSection
                        title="Image storage"
                        description="Where built images are kept. Switching starts empty, so redeploy your Apps afterwards."
                    >
                        <RegistryStorageSettings computeId={compute.id} />
                    </SetSection>
                    <SetSection title="Remove Compute" description="Takes this Compute out of Fastploy.">
                        <SettingRows>
                            <SettingRow
                                label={`Remove ${compute.name}`}
                                hint={
                                    environmentCount > 0
                                        ? "Move its Environments to another Compute first."
                                        : "Fastploy uninstalls itself from every Server."
                                }
                            >
                                <DisconnectComputeDialog
                                    computeId={compute.id}
                                    computeName={compute.name}
                                    environmentCount={environmentCount}
                                    projects={projects}
                                >
                                    <Button variant="destructive">
                                        <IconTrashFilled aria-hidden="true" />
                                        Remove Compute
                                    </Button>
                                </DisconnectComputeDialog>
                            </SettingRow>
                        </SettingRows>
                    </SetSection>
                </TabsContent>
            </ComputeDetailTabs>
        </div>
    );
}

/** A setting: its name and what it does on the left, its control on the right, a settings card there unboxed. */
function SetSection({
    title,
    description,
    children,
}: {
    title: string;
    description: React.ReactNode;
    children: React.ReactNode;
}) {
    return (
        <section className="cp-set-section" aria-label={title} data-settings-section>
            <header>
                <h2>{title}</h2>
                <p>{description}</p>
            </header>
            <div className="cp-set-body">{children}</div>
        </section>
    );
}

/** How many security findings the Servers report, beside the tab's name, once they have reported. */
function SecurityCount({ computeId }: { computeId: string }) {
    const { data } = useComputeSecurity(computeId);
    const counts = data?.security?.counts;
    if (!counts) return null;
    const findings = Object.values(counts).reduce((sum, count) => sum + count, 0);
    return findings > 0 ? <span className="count">{findings}</span> : null;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** What the line says while the Compute is not connected. */
const STATUS_LINE: Record<string, string> = {
    CONNECTING: "Its first Server hasn't connected yet",
    UNREACHABLE: "Fastploy can't reach this Compute",
    DECOMMISSIONING: "Removing this Compute",
};

/**
 * The Compute's mark and name, then "3 Servers · 3 Projects · 13 Apps", the worst Server state, and what losing a
 * Server would do; while it is not connected, what is wrong instead.
 */
function ComputeHead({ page, levels }: { page: ComputePage; levels: UsageLevels }) {
    const { compute, servers } = page;
    const setupPending = compute.status !== "READY";
    return (
        <div className="page-head">
            <div className="min-w-0">
                <div className="cp-head-title">
                    <span className="mark lg">
                        <ProductIcon.compute aria-hidden="true" />
                    </span>
                    <h1 className="truncate" title={compute.name}>
                        {compute.name}
                    </h1>
                </div>
                <p className="sub">
                    <HeadLine page={page} levels={levels} />
                </p>
            </div>
            {compute.status !== "DECOMMISSIONING" && (
                <div className="actions">
                    <Button asChild>
                        <Link href={`/compute/add?compute=${compute.id}`}>
                            <IconCirclePlusFilled aria-hidden="true" />
                            {setupPending && (servers?.length ?? 0) === 0 ? "Continue setup" : "Add Server"}
                        </Link>
                    </Button>
                </div>
            )}
        </div>
    );
}

function HeadLine({ page, levels }: { page: ComputePage; levels: UsageLevels }) {
    const { compute, servers } = page;
    const line = STATUS_LINE[compute.status];
    if (line) {
        const { tone } = describeStatus("compute", compute.status);
        return (
            <span className="status">
                <span className={cn("dot", tone === "destructive" ? "danger" : "warn")} aria-hidden="true" />
                {line}
            </span>
        );
    }
    if (!servers) return "Can't load its Servers right now";
    const counts = [
        plural(servers.length, "Server"),
        plural(page.projects.length, "Project"),
        plural(page.appCount, "App"),
    ].join(" · ");
    if (servers.length === 0) return <span>{counts}</span>;
    const state = rollup(servers.map(serverView), levels);
    const fo = failover(servers, page.shortestRoom);
    const parts = [
        <span key="counts">{counts}</span>,
        <span key="state" className={cn("status", state.tone === "danger" && "danger-text")}>
            <span className={cn("dot", state.tone)} aria-hidden="true" />
            {state.text}
        </span>,
        <FailoverTerm key="failover" state={fo} />,
    ];
    return parts.map((part, index) => (
        <Fragment key={part.key}>
            {index > 0 && <span className="sep-dot" />}
            {part}
        </Fragment>
    ));
}
