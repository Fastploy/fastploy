// react-doctor-disable-next-line react-doctor/prefer-dynamic-import -- server-resources-table.tsx is the only importer of this module and loads it with React.lazy, so recharts already ships as an on-demand chunk.
import { Label, PolarRadiusAxis, RadialBar, RadialBarChart } from "recharts";
import type { ServerResourceModel } from "@/shared/model/server-resource.model";
import { DISK_USAGE_THRESHOLDS, diskUsage } from "@/shared/utils/disk-usage.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { DetailCenterLabel } from "@/web/components/custom/resource-usage-charts";
import { type ChartConfig, ChartContainer, ChartTooltip, ChartTooltipContent } from "@/web/components/ui/chart";
import { usageColor } from "@/web/lib/utils/usage-tone.utils";

function DiskTooltipValue({ value, name, config }: { value: number; name: string; config: ChartConfig }) {
    const itemConfig = config[name];

    return (
        <div className="flex gap-2">
            <div className="size-2 self-center rounded" style={{ backgroundColor: itemConfig?.color }} />
            <div className="flex-1">{itemConfig?.label ?? name}:</div>
            <div>{SizeConverter.convertBytesToReadableSize(value)}</div>
        </div>
    );
}

export default function ChartDiskResources({ nodeResource }: { nodeResource: ServerResourceModel }) {
    const disk = diskUsage(nodeResource);
    const diskUsed = disk.used;
    const diskFree = Math.max(0, disk.capacity - diskUsed);

    const chartData = [{ diskUsed, diskFree }];

    const chartConfig = {
        diskUsed: {
            label: "Used",
            color: usageColor(disk.usedPercent, DISK_USAGE_THRESHOLDS),
        },
        diskFree: {
            label: "Free",
            color: "hsl(var(--muted))",
        },
    } satisfies ChartConfig;

    return (
        <ChartContainer config={chartConfig} className="mx-auto aspect-square w-full max-w-[220px]">
            <RadialBarChart data={chartData} innerRadius={80} outerRadius={110}>
                <ChartTooltip
                    cursor={false}
                    content={
                        <ChartTooltipContent
                            hideLabel
                            formatter={(value, name) => (
                                <DiskTooltipValue value={value as number} name={String(name)} config={chartConfig} />
                            )}
                        />
                    }
                />
                <PolarRadiusAxis tick={false} tickLine={false} axisLine={false}>
                    <Label
                        content={
                            <DetailCenterLabel
                                value={`${disk.usedPercent.toFixed(0)}%`}
                                label="Used"
                                detail={`${SizeConverter.convertBytesToReadableSize(
                                    diskUsed,
                                    1,
                                    true,
                                )} / ${SizeConverter.convertBytesToReadableSize(disk.capacity, 1)}`}
                            />
                        }
                    />
                </PolarRadiusAxis>
                <RadialBar
                    dataKey="diskUsed"
                    stackId="a"
                    cornerRadius={5}
                    fill="var(--color-diskUsed)"
                    className="stroke-transparent stroke-2"
                />
                <RadialBar
                    dataKey="diskFree"
                    fill="var(--color-diskFree)"
                    stackId="a"
                    cornerRadius={5}
                    className="stroke-transparent stroke-2"
                />
            </RadialBarChart>
        </ChartContainer>
    );
}
