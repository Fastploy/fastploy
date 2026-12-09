import * as React from "react";
import type { TooltipValueType } from "recharts";
// react-doctor-disable-next-line react-doctor/prefer-dynamic-import -- only src/web/pages/monitoring/disk-chart.tsx imports this, and server-resources-table.tsx loads it with React.lazy, so recharts is already an on-demand chunk
import * as RechartsPrimitive from "recharts";
import { formatNumber } from "@/shared/format/number";
import { cn } from "@/web/lib/utils/utils";

// Format: { THEME_NAME: CSS_SELECTOR }
const THEMES = { light: "", dark: ".dark" } as const;
type TooltipNameType = number | string;

export type ChartConfig = {
    [k in string]: {
        label?: React.ReactNode;
        icon?: React.ComponentType;
    } & ({ color?: string; theme?: never } | { color?: never; theme: Record<keyof typeof THEMES, string> });
};

type ChartContextProps = {
    config: ChartConfig;
};

const ChartContext = React.createContext<ChartContextProps | null>(null);

function useChart() {
    const context = React.useContext(ChartContext);

    if (!context) {
        throw new Error("useChart must be used within a <ChartContainer />");
    }

    return context;
}

const ChartContainer = React.forwardRef<
    HTMLDivElement,
    React.ComponentProps<"div"> & {
        config: ChartConfig;
        children: React.ComponentProps<typeof RechartsPrimitive.ResponsiveContainer>["children"];
    }
>(({ id, className, children, config, ...props }, ref) => {
    const uniqueId = React.useId();
    const chartId = `chart-${id || uniqueId.replace(/:/g, "")}`;
    const chartContext = React.useMemo(() => ({ config }), [config]);

    return (
        <ChartContext.Provider value={chartContext}>
            <div
                data-chart={chartId}
                ref={ref}
                className={cn(
                    "flex aspect-video justify-center text-xs [&_.recharts-cartesian-axis-tick_text]:fill-muted-foreground [&_.recharts-cartesian-grid_line[stroke='#ccc']]:stroke-border/50 [&_.recharts-curve.recharts-tooltip-cursor]:stroke-border [&_.recharts-dot[stroke='#fff']]:stroke-transparent [&_.recharts-layer]:outline-none [&_.recharts-polar-grid_[stroke='#ccc']]:stroke-border [&_.recharts-radial-bar-background-sector]:fill-muted [&_.recharts-rectangle.recharts-tooltip-cursor]:fill-muted [&_.recharts-reference-line_[stroke='#ccc']]:stroke-border [&_.recharts-sector[stroke='#fff']]:stroke-transparent [&_.recharts-sector]:outline-none [&_.recharts-surface]:outline-none",
                    className,
                )}
                {...props}
            >
                <ChartStyle id={chartId} config={config} />
                <RechartsPrimitive.ResponsiveContainer>{children}</RechartsPrimitive.ResponsiveContainer>
            </div>
        </ChartContext.Provider>
    );
});
ChartContainer.displayName = "Chart";

const ChartStyle = ({ id, config }: { id: string; config: ChartConfig }) => {
    const colorConfig = Object.entries(config).filter(([_, config]) => config.theme || config.color);

    if (!colorConfig.length) {
        return null;
    }

    const stylesheet = Object.entries(THEMES)
        .map(
            ([theme, prefix]) => `
${prefix} [data-chart=${id}] {
${colorConfig
    .map(([key, itemConfig]) => {
        const color = itemConfig.theme?.[theme as keyof typeof itemConfig.theme] || itemConfig.color;
        return color ? `  --color-${key}: ${color};` : null;
    })
    .join("\n")}
}
`,
        )
        .join("\n");

    return <style>{stylesheet}</style>;
};

const ChartTooltip = RechartsPrimitive.Tooltip;

type TooltipItem = NonNullable<
    RechartsPrimitive.DefaultTooltipContentProps<TooltipValueType, TooltipNameType>["payload"]
>[number];

const ChartTooltipContent = React.forwardRef<
    HTMLDivElement,
    React.ComponentProps<typeof RechartsPrimitive.Tooltip> &
        React.ComponentProps<"div"> & {
            hideLabel?: boolean;
        } & Omit<RechartsPrimitive.DefaultTooltipContentProps<TooltipValueType, TooltipNameType>, "accessibilityLayer">
>(({ active, payload, className, hideLabel = false, label, formatter }, ref) => {
    const { config } = useChart();

    if (!active || !payload?.length) {
        return null;
    }

    return (
        <div
            ref={ref}
            className={cn(
                "grid min-w-[8rem] items-start gap-2 rounded-lg border border-border/50 bg-background px-3 py-2 text-xs shadow-xl",
                className,
            )}
        >
            {hideLabel ? null : <TooltipLabel config={config} item={payload[0]} label={label} />}
            <div className="grid gap-2">
                {payload.map((item, index) => (
                    <div
                        key={`${itemKey(item.name, item.dataKey)}-${String(item.value)}`}
                        className="flex w-full flex-wrap gap-2 [&>svg]:h-2.5 [&>svg]:w-2.5 [&>svg]:text-muted-foreground items-center"
                    >
                        {formatter && item?.value !== undefined && item.name ? (
                            formatter(item.value, item.name, item, index, item.payload)
                        ) : (
                            <TooltipItemRow config={config} item={item} />
                        )}
                    </div>
                ))}
            </div>
        </div>
    );
});
ChartTooltipContent.displayName = "ChartTooltip";

function TooltipLabel({ config, item, label }: { config: ChartConfig; item: TooltipItem; label: unknown }) {
    const value =
        typeof label === "string"
            ? config[label]?.label || label
            : getPayloadConfigFromPayload(config, item, itemKey(item.dataKey, item.name))?.label;
    return value ? <div className="font-medium">{value}</div> : null;
}

function TooltipItemRow({ config, item }: { config: ChartConfig; item: TooltipItem }) {
    const itemConfig = getPayloadConfigFromPayload(config, item, itemKey(item.name, item.dataKey));
    const indicatorColor = item.payload.fill || item.color;
    return (
        <>
            {itemConfig?.icon ? (
                <itemConfig.icon />
            ) : (
                <div
                    className="shrink-0 rounded-[2px] border-(--color-border) bg-(--color-bg) h-2.5 w-2.5"
                    style={{ "--color-bg": indicatorColor, "--color-border": indicatorColor } as React.CSSProperties}
                />
            )}
            <div className="flex flex-1 justify-between leading-none items-center">
                <div className="grid gap-2">
                    <span className="text-muted-foreground">{itemConfig?.label || item.name}</span>
                </div>
                {item.value && (
                    <span className="font-mono font-medium tabular-nums text-foreground">
                        {typeof item.value === "number" ? formatNumber(item.value) : String(item.value)}
                    </span>
                )}
            </div>
        </>
    );
}

/** The first of an item's name or data key that is text or a number; a data key may also be a function. */
function itemKey(...candidates: unknown[]) {
    const key = candidates.find(
        (candidate) => (typeof candidate === "string" || typeof candidate === "number") && !!candidate,
    );
    return key === undefined ? "value" : String(key);
}

/** The config entry for a payload item: the item's (or its data row's) `key` value names it, else `key` itself. */
function getPayloadConfigFromPayload(config: ChartConfig, payload: unknown, key: string) {
    if (!isObject(payload)) return undefined;
    const configLabelKey = stringAt(payload, key) ?? stringAt(payload.payload, key) ?? key;
    return configLabelKey in config ? config[configLabelKey] : config[key];
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function stringAt(value: unknown, key: string) {
    const property = isObject(value) ? value[key] : undefined;
    return typeof property === "string" ? property : undefined;
}

export { ChartContainer, ChartTooltip, ChartTooltipContent };
