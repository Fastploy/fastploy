import { IconDeviceSdCard as HardDrive, IconServer2 as ServerIcon } from "@tabler/icons-react";
import { lazy, type ReactNode, Suspense, useState } from "react";
import type { ComputeServerResourceModel } from "@/shared/model/compute-server-resource.model";
import type { MetricRange } from "@/shared/model/metrics.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { MetricRangePicker } from "@/web/components/custom/metric-chart-card";
import { PageSection } from "@/web/components/custom/page-header";
import { UsageMeterItem } from "@/web/components/custom/resource-usage-charts";
import ServerResourceUsageCell from "@/web/components/custom/server-resource-usage-cell";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Link } from "@/web/components/ui/link";
import { Sheet, SheetBody, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/web/components/ui/sheet";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/web/components/ui/table";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";

import ServerUsageCharts from "./server-usage-charts";

// The disk chart only shows in a Server's details, so Recharts loads when they open.
const ChartDiskResources = lazy(() => import("./disk-chart"));

function ServerResourceRow({ node, showCompute }: { node: ComputeServerResourceModel; showCompute: boolean }) {
    return (
        <TableRow>
            <TableCell className="min-w-[160px] max-w-[240px]">
                <span className="block truncate font-mono text-xs" title={node.name}>
                    {node.name}
                </span>
            </TableCell>
            {showCompute && (
                <TableCell className="whitespace-nowrap text-muted-foreground">{node.computeName}</TableCell>
            )}
            <ServerResourceUsageCell resource={node} metric="cpu" className="w-[25%]" />
            <ServerResourceUsageCell resource={node} metric="ram" className="w-[25%]" />
            <ServerResourceUsageCell resource={node} metric="storage" className="w-[25%]" />
            <TableCell className="text-right">
                <NodeDetailsSheet node={node} />
            </TableCell>
        </TableRow>
    );
}

export default function ServerResourcesTable({
    nodes,
    selectedComputeId,
    note,
}: {
    nodes: ComputeServerResourceModel[];
    selectedComputeId?: string;
    /** Beside the title, such as "Couldn't refresh". */
    note?: ReactNode;
}) {
    // A Compute column only helps tell Servers apart when they come from more than one Compute.
    const showCompute = !selectedComputeId && new Set(nodes.map(({ computeId }) => computeId)).size > 1;
    const paged = usePagedItems(nodes);

    return (
        <PageSection title="Servers" actions={note}>
            <div>
                <div className="overflow-hidden rounded-xl border bg-card">
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Server</TableHead>
                                {showCompute && <TableHead>Compute</TableHead>}
                                <TableHead>CPU</TableHead>
                                <TableHead>Memory</TableHead>
                                <TableHead>Storage</TableHead>
                                <TableHead className="text-right">
                                    <span className="sr-only">Actions</span>
                                </TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {paged.items.map((node) => (
                                <ServerResourceRow
                                    key={`${node.computeId}:${node.name}`}
                                    node={node}
                                    showCompute={showCompute}
                                />
                            ))}
                        </TableBody>
                    </Table>
                </div>
                {paged.pager}
            </div>
        </PageSection>
    );
}

/** One Server's usage over a range of its own, below its numbers as they are now. */
function ServerHistory({ computeId, serverName }: { computeId: string; serverName: string }) {
    const [range, setRange] = useState<MetricRange>("1h");
    return (
        <section aria-label="Usage over time" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-heading-14">Over time</h3>
                <MetricRangePicker value={range} onChange={setRange} />
            </div>
            <ServerUsageCharts key={range} range={range} computeId={computeId} serverName={serverName} />
        </section>
    );
}

function NodeDetailsSheet({ node }: { node: ComputeServerResourceModel }) {
    return (
        <Sheet>
            <SheetTrigger asChild>
                <Button variant="ghost" size="sm">
                    View details
                </Button>
            </SheetTrigger>
            <SheetContent size="lg">
                <SheetHeader
                    leading={<ServerIcon className="size-5 text-muted-foreground" />}
                    actions={
                        <Button asChild variant="outline" size="sm">
                            <Link href={`/compute/${node.computeId}`}>Open in Compute</Link>
                        </Button>
                    }
                >
                    <SheetTitle>{node.name}</SheetTitle>
                </SheetHeader>
                <SheetBody className="grid gap-6">
                    <Card>
                        <CardContent className="grid gap-6 pt-6 md:grid-cols-2">
                            <UsageMeterItem
                                meter={{
                                    label: "CPU",
                                    used: node.cpuUsage,
                                    capacity: node.cpuCapacity,
                                    format: (value) => `${Number(value.toFixed(2))} cores`,
                                }}
                            />
                            <UsageMeterItem
                                meter={{
                                    label: "Memory",
                                    used: node.ramUsage,
                                    capacity: node.ramCapacity,
                                    format: (value) => SizeConverter.convertBytesToReadableSize(value, 1),
                                }}
                            />
                        </CardContent>
                    </Card>
                    <Card>
                        <CardHeader className="pb-2">
                            <CardTitle className="flex items-center gap-2" variant="muted">
                                <HardDrive className="size-4" />
                                Storage
                            </CardTitle>
                        </CardHeader>
                        <CardContent>
                            <Suspense
                                fallback={
                                    <Skeleton className="mx-auto aspect-square w-full max-w-[220px] rounded-full" />
                                }
                            >
                                <ChartDiskResources nodeResource={node} />
                            </Suspense>
                        </CardContent>
                    </Card>
                    <ServerHistory computeId={node.computeId} serverName={node.name} />
                </SheetBody>
            </SheetContent>
        </Sheet>
    );
}
