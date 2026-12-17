import {
    IconAlertCircleFilled,
    IconCirclePlusFilled,
    IconDotsFilled,
    IconWorldFilled,
    IconX,
} from "@tabler/icons-react";
import { useState } from "react";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { cn } from "@/web/lib/utils/utils";
import { CANVAS, CONNECTIONS, type ServiceNode } from "./reference-data";
import { Mono, StateChip, StateDot } from "./reference-parts";
import { ReferenceShell } from "./reference-shell";

const SELECTED = "api";
const NODE = { width: 176, height: 88, columnX: [24, 236, 448], rowY: 112, top: 96 };
const DOMAINS = [
    { host: "shop.northwind.co", app: "web" },
    { host: "api.northwind.co", app: "api" },
];

const position = (node: ServiceNode) => ({
    x: NODE.columnX[node.column],
    y: NODE.top + node.row * NODE.rowY,
});
const byName = (name: string) => CANVAS.find((node) => node.name === name) as ServiceNode;

/** On the selected App's path: itself, what reaches it and what it calls. Everything else dims. */
function onPath(name: string) {
    return name === SELECTED || CONNECTIONS.some(([from, to]) => from === SELECTED && to === name);
}

function curve(fromX: number, fromY: number, toX: number, toY: number) {
    const middle = (fromX + toX) / 2;
    return `M ${fromX} ${fromY} C ${middle} ${fromY}, ${middle} ${toY}, ${toX} ${toY}`;
}

/** Lines: public traffic from each domain in info blue, configured connections between Apps in grey. */
function Lines() {
    const internet = { x: NODE.columnX[0] + 176, rowHeight: 36, top: NODE.top + 54 };
    return (
        <svg aria-hidden className="pointer-events-none absolute inset-0 size-full" role="presentation">
            {DOMAINS.map(({ host, app }, index) => {
                const to = position(byName(app));
                return (
                    <path
                        key={host}
                        d={curve(internet.x, internet.top + index * internet.rowHeight, to.x, to.y + NODE.height / 2)}
                        className={cn("fill-none stroke-info", app === SELECTED ? "opacity-90" : "opacity-30")}
                        strokeWidth={1.5}
                    />
                );
            })}
            {CONNECTIONS.map(([from, to]) => {
                const start = position(byName(from));
                const end = position(byName(to));
                return (
                    <path
                        key={`${from}-${to}`}
                        d={curve(start.x + NODE.width, start.y + NODE.height / 2, end.x, end.y + NODE.height / 2)}
                        className={cn(
                            "fill-none stroke-muted-foreground",
                            from === SELECTED ? "opacity-80" : "opacity-20",
                        )}
                        strokeWidth={1.5}
                        strokeDasharray={from === SELECTED ? undefined : "4 4"}
                    />
                );
            })}
        </svg>
    );
}

function InternetCard() {
    return (
        <div
            className="absolute w-44 rounded-lg border bg-card shadow-sm"
            style={{ left: NODE.columnX[0], top: NODE.top }}
        >
            <p className="flex h-8 items-center gap-2 border-b px-3 text-label-12 text-muted-foreground">
                <IconWorldFilled className="size-3" aria-hidden /> Internet
            </p>
            <ul className="py-1">
                {DOMAINS.map(({ host, app }) => (
                    <li
                        key={host}
                        className={cn(
                            "flex h-9 items-center px-3 font-mono text-label-12",
                            app !== SELECTED && "text-ink-3",
                        )}
                    >
                        {host}
                    </li>
                ))}
            </ul>
        </div>
    );
}

function Node({ node }: { node: ServiceNode }) {
    const { x, y } = position(node);
    const selected = node.name === SELECTED;
    return (
        <button
            type="button"
            aria-pressed={selected}
            className={cn(
                "absolute flex flex-col justify-between rounded-lg border bg-card p-3 text-left shadow-sm transition-opacity duration-base focus-visible:focus-ring",
                selected && "border-foreground/40 shadow-ring-node",
                !onPath(node.name) && "opacity-50",
            )}
            style={{ left: x, top: y, width: NODE.width, minHeight: NODE.height }}
        >
            <span className="min-w-0">
                <span className="block truncate text-label-14 text-foreground">{node.name}</span>
                <span className="block truncate text-copy-13 text-muted-foreground">{node.kind}</span>
            </span>
            {node.deployFailed ? (
                // The newest deploy failed, but the App runs: the dot says so, and the chip says what failed.
                <span className="mt-2 space-y-2" title={node.lastDeploy}>
                    <span className="flex items-center gap-2 text-label-13 text-muted-foreground">
                        <span aria-hidden className="size-2 shrink-0 rounded-full bg-success" />
                        Previous version runs
                    </span>
                    <span className="flex w-fit items-center gap-1 rounded-chip bg-danger/12 px-2 py-1 text-label-12 text-danger">
                        <IconAlertCircleFilled className="size-3 shrink-0" aria-hidden />
                        New deploy failed
                    </span>
                </span>
            ) : (
                <span className="flex items-center justify-between gap-2">
                    <StateDot state={node.state} />
                    <span className="truncate text-label-12 text-tertiary">{node.lastDeploy}</span>
                </span>
            )}
        </button>
    );
}

function Toolbar({ view, className }: { view: "canvas" | "list"; className?: string }) {
    const [picked, setPicked] = useState<string>();
    return (
        <div className={cn("flex items-center gap-2", className)}>
            <SegmentedControl value={picked ?? view} onValueChange={setPicked} aria-label="View">
                <SegmentedControlItem value="canvas">Canvas</SegmentedControlItem>
                <SegmentedControlItem value="list">List</SegmentedControlItem>
            </SegmentedControl>
            <Button size="sm">
                <IconCirclePlusFilled /> New
            </Button>
        </div>
    );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div className="grid grid-cols-[8rem_minmax(0,1fr)] gap-4 py-3">
            <dt className="text-copy-13 text-muted-foreground">{label}</dt>
            <dd className="min-w-0 text-copy-13 text-foreground">{children}</dd>
        </div>
    );
}

const LOG_LINES = [
    ["09:59:41", "GET /v1/products/281/availability 200 12ms"],
    ["09:59:41", "GET /v1/cart 200 31ms"],
    ["09:59:40", "POST /v1/checkout/session 201 184ms"],
    ["09:59:38", "cache hit availability:281 (age 21s)"],
];

/** The App panel: the same route as the App's page, drawn beside the canvas. */
function AppPanel() {
    return (
        <section
            aria-label="api settings"
            className="flex min-h-0 flex-col border-l bg-background md:w-[32rem] md:shrink-0"
        >
            <div className="flex items-start gap-3 border-b px-6 py-4">
                <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-3">
                        <h2 className="text-heading-20">api</h2>
                        <StateDot state="running" />
                    </div>
                    <p className="truncate text-copy-13 text-muted-foreground">
                        Dockerfile · northwind/storefront · main · <Mono>7c2e0d1</Mono>
                    </p>
                </div>
                <Button variant="brand" size="sm">
                    <ProductIcon.deployment /> Deploy
                </Button>
                <Button variant="ghost" size="icon-sm" aria-label="More actions">
                    <IconDotsFilled />
                </Button>
                <Button variant="ghost" size="icon-sm" aria-label="Close">
                    <IconX />
                </Button>
            </div>
            <nav aria-label="api" className="flex gap-6 border-b px-6 text-label-14">
                {["Overview", "Deployments", "Logs", "Variables", "Settings"].map((tab, index) => (
                    <a
                        key={tab}
                        href="#reference"
                        aria-current={index === 0 ? "page" : undefined}
                        className={cn(
                            "border-b-2 py-2",
                            index === 0
                                ? "border-foreground text-foreground"
                                : "border-transparent text-muted-foreground hover:text-foreground",
                        )}
                    >
                        {tab}
                    </a>
                ))}
            </nav>
            <div className="space-y-8 overflow-y-auto px-6 py-6">
                <dl className="divide-y">
                    <Fact label="Replicas">2 of 2 running, on fra-1 and fra-2</Fact>
                    <Fact label="Domains">
                        api.northwind.co <span className="text-muted-foreground">· api.northwind.fastploy.app</span>
                    </Fact>
                    <Fact label="Last Deployment">
                        <span className="flex flex-wrap items-center gap-2">
                            <StateChip state="deployed" /> 29 min ago · <Mono>7c2e0d1</Mono>
                        </span>
                    </Fact>
                    <Fact label="Connects to">postgres and redis, by DATABASE_URL and REDIS_URL</Fact>
                    <Fact label="Last hour">940 requests/min · 41 ms median · 0.21 of 2 cores · 312 MB of 1 GB</Fact>
                </dl>
                <div className="space-y-2">
                    <h3 className="text-heading-14">Latest logs</h3>
                    <ol className="space-y-1 rounded-lg border bg-console p-3 font-mono text-label-12">
                        {LOG_LINES.map(([time, line]) => (
                            <li key={`${time}${line}`} className="flex gap-3">
                                <span className="shrink-0 text-tertiary">{time}</span>
                                <span className="min-w-0 truncate text-muted-foreground">{line}</span>
                            </li>
                        ))}
                    </ol>
                </div>
            </div>
        </section>
    );
}

/** On a phone a Project opens as its list; tapping an App opens its page. */
function PhoneList() {
    return (
        <div className="space-y-4 p-4 md:hidden">
            <Toolbar view="list" />
            <ListRowGroup>
                {CANVAS.map((node) => (
                    <ListRow key={node.name} interactive density="comfortable" className="justify-between">
                        <span className="min-w-0">
                            <span className="block truncate text-label-14">{node.name}</span>
                            <span className="block truncate text-copy-13 text-muted-foreground">
                                {node.domain ?? node.kind}
                            </span>
                            {node.deployFailed && (
                                <span className="block text-copy-13 text-danger">{node.lastDeploy}</span>
                            )}
                        </span>
                        <StateDot state={node.state} />
                    </ListRow>
                ))}
            </ListRowGroup>
        </div>
    );
}

/** Reference screen 2, the Project canvas with its App panel open. */
export function CanvasScreen() {
    return (
        <ReferenceShell active="Projects" crumbs={[{ label: "Storefront" }, { label: "Production", chip: true }]} bleed>
            <h1 className="sr-only">Storefront, Production</h1>
            <PhoneList />
            <div className="hidden min-h-0 flex-1 md:flex">
                <div
                    className="relative min-w-0 flex-1 overflow-hidden"
                    style={{
                        backgroundImage: "radial-gradient(var(--stroke-strong) 1px, transparent 1px)",
                        backgroundSize: "16px 16px",
                    }}
                >
                    <div className="absolute left-0 top-0 z-raised">
                        <Toolbar view="canvas" className="p-4" />
                    </div>
                    <div className="absolute inset-0 top-12">
                        <Lines />
                        <InternetCard />
                        {CANVAS.map((node) => (
                            <Node key={node.name} node={node} />
                        ))}
                    </div>
                </div>
                <AppPanel />
            </div>
        </ReferenceShell>
    );
}
