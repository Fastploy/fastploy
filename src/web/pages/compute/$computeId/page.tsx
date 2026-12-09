import { IconPackages, IconTrash } from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import { computeContracts } from "@/shared/contracts/app/compute";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { SettingsSections } from "@/web/components/custom/settings-sections";
import { Button } from "@/web/components/ui/button";
import { Skeleton } from "@/web/components/ui/skeleton";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { NoAccess } from "@/web/lib/permissions/can";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { AddServerDialog, ResumeComputeConnectionDialog } from "../compute-dialogs";
import { DecommissionProgress, DisconnectComputeDialog } from "../disconnect-compute-dialog";
import BuildCapacitySettings from "./build-capacity-settings";
import ComputeDetailTabs from "./compute-detail-tabs";
import ComputeOverviewTab from "./compute-overview-tab";
import RegistryStorageSettings from "./registry-storage-settings";
import { ComputeSecurityTab } from "./security-tab";
import SystemUpdates from "./system-updates";

export default function ComputeDetailPage({ computeId }: { computeId: string }) {
    const { permissions } = usePermissions();
    if (permissions && !permissions.can.manageCompute) return <NoAccess />;
    return <ComputeDetail computeId={computeId} />;
}

function ComputeDetail({ computeId }: { computeId: string }) {
    const page = useApiQuery(computeContracts.getCompute, { params: { computeId } });
    if (!page.data) {
        return (
            <PageShell>
                <PageHeader title="Compute" />
                {page.error ? (
                    <ErrorBlock presentation={presentFailure(page.error)} />
                ) : (
                    <Skeleton className="h-40 w-full" />
                )}
            </PageShell>
        );
    }
    const { compute, servers, environmentCount, projects } = page.data;

    if (compute.status === "DECOMMISSIONING") {
        return <DecommissioningCompute computeId={compute.id} computeName={compute.name} />;
    }

    const setupPending = compute.status !== "READY";

    return (
        <PageShell>
            <PageHeader
                title={compute.name}
                status={<StatusBadge object="compute" status={compute.status} />}
                description={headerLine(page.data)}
                actions={<HeaderAction compute={compute} setupPending={setupPending} />}
            />
            <BreadcrumbSetter
                items={[
                    { name: "Compute", url: "/compute" },
                    { name: compute.name, url: `/compute/${compute.id}` },
                ]}
            />
            <ComputeDetailTabs>
                <TabsList>
                    <TabsTrigger value="overview">Overview</TabsTrigger>
                    <TabsTrigger value="security">Security</TabsTrigger>
                    <TabsTrigger value="updates">Updates</TabsTrigger>
                    <TabsTrigger value="settings">Settings</TabsTrigger>
                </TabsList>

                <TabsContent value="overview">
                    <ComputeOverviewTab page={page.data} />
                </TabsContent>

                <TabsContent value="security">
                    <ComputeSecurityTab computeId={compute.id} />
                </TabsContent>

                <TabsContent value="updates">
                    <SettingsSections
                        filterable={false}
                        sections={[
                            {
                                id: "system-updates",
                                title: "System updates",
                                icon: <IconPackages />,
                                content: <SystemUpdates computeId={compute.id} />,
                            },
                        ]}
                    />
                </TabsContent>

                {/* Destructive actions live last, never on the tab people land on. */}
                <TabsContent value="settings">
                    <SettingsSections
                        filterable={false}
                        sections={[
                            {
                                id: "build-capacity",
                                mergeHeading: true,
                                title: "Build capacity",
                                icon: <ProductIcon.build />,
                                content: <BuildCapacitySettings computeId={compute.id} servers={servers ?? []} />,
                            },
                            {
                                id: "image-storage",
                                mergeHeading: true,
                                title: "Image storage",
                                icon: <ProductIcon.containerRegistry />,
                                content: <RegistryStorageSettings computeId={compute.id} />,
                            },
                            {
                                id: "remove",
                                title: "Remove Compute",
                                description: removeDescription(environmentCount),
                                icon: <IconTrash />,
                                content: (
                                    <DisconnectComputeDialog
                                        computeId={compute.id}
                                        computeName={compute.name}
                                        environmentCount={environmentCount}
                                        projects={projects}
                                    >
                                        <Button variant="outline" className="text-danger hover:text-danger">
                                            Remove Compute
                                        </Button>
                                    </DisconnectComputeDialog>
                                ),
                            },
                        ]}
                    />
                </TabsContent>
            </ComputeDetailTabs>
        </PageShell>
    );
}

type ComputePage = OutputOf<typeof computeContracts.getCompute>;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** What the status badge beside the name does not say by itself. */
const STATUS_LINE: Record<string, string> = {
    CONNECTING: "Its first Server hasn't connected yet",
    UNREACHABLE: "Fastploy can't reach this Compute",
};

/**
 * The line under the name: what is wrong while it is set up or cannot be reached; once connected, what it holds, as
 * "4 Servers · 3 Projects · 12 Apps".
 */
function headerLine(page: ComputePage) {
    const line = STATUS_LINE[page.compute.status];
    if (line) return line;
    if (!page.servers) return "Can't load its Servers right now";
    return [
        plural(page.servers.length, "Server"),
        plural(page.projects.length, "Project"),
        plural(page.appCount, "App"),
    ].join(" · ");
}
type DetailCompute = ComputePage["compute"];

function HeaderAction({ compute, setupPending }: { compute: DetailCompute; setupPending: boolean }) {
    if (setupPending) {
        return (
            <ResumeComputeConnectionDialog computeId={compute.id} computeName={compute.name}>
                <Button>Continue setup</Button>
            </ResumeComputeConnectionDialog>
        );
    }
    return <AddServerDialog computeId={compute.id} computeName={compute.name} />;
}

function removeDescription(environmentCount: number) {
    return environmentCount > 0 ? "Move its Environments to another Compute first." : undefined;
}

function DecommissioningCompute({ computeId, computeName }: { computeId: string; computeName: string }) {
    return (
        <PageShell>
            <PageHeader title={computeName} description="Removing this Compute" />
            <BreadcrumbSetter
                items={[
                    { name: "Compute", url: "/compute" },
                    { name: computeName, url: `/compute/${computeId}` },
                ]}
            />
            <DecommissionProgress computeId={computeId} computeName={computeName} />
        </PageShell>
    );
}
