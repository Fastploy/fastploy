import {
    IconChevronRight,
    IconCirclePlusFilled,
    IconDeviceDesktopFilled,
    IconSettingsFilled,
} from "@tabler/icons-react";
import { Fragment, type ReactNode } from "react";
import type { OutputOf } from "@/shared/api/client";
import type { computeContracts } from "@/shared/contracts/app/compute";
import type { ComputeServerModel } from "@/shared/model/compute-management.model";
import { describeStatus } from "@/shared/status/registry";
import { projectPath } from "@/shared/utils/dashboard-paths.utils";
import { MoreRows } from "@/web/components/custom/list-limit";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Progress } from "@/web/components/ui/progress";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { cn } from "@/web/lib/utils/utils";
import { RoleChips, useForgetServer } from "./$computeId/compute-servers";
import {
    amountOf,
    diskLine,
    downLine,
    failover,
    MEASURE_NAMES,
    type Measure,
    pastLevel,
    type Rollup,
    rollup,
    type ServerView,
    serverStatus,
    serversWord,
    serverView,
    type UsageLevels,
} from "./compute-view.utils";
import { DisconnectComputeDialog } from "./disconnect-compute-dialog";
import { FailoverTerm } from "./failover-term";

type ComputeSummary = OutputOf<typeof computeContracts.listComputes>[number];
export type ComputePage = OutputOf<typeof computeContracts.getCompute>;

/** A Compute lists this many Servers, those that need a look first, then "Show all". */
const SERVERS_SHOWN = 4;
/** Project chips beside a Compute's name before "+K". */
const PROJECTS_SHOWN = 3;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const RANK = { danger: 2, warn: 1, ok: 0 } as const;

/** Placeholder rows while a Compute's Servers load, as many as it has, up to the rows it shows. */
const SKELETON_ROWS = ["first", "second", "third", "fourth"];

/** The rollup as words: one Server links to its details; several are named in the tooltip. */
function RollupBit({
    computeId,
    text,
    tone,
    list,
}: {
    computeId: string;
    text: string;
    tone: string;
    list: ServerView[];
}) {
    const className = cn(tone === "danger" && "text-danger-text", tone === "warn" && "text-warn-text");
    if (list.length === 1) {
        return (
            <Link className={className} href={`/compute/${computeId}?server=${encodeURIComponent(list[0].name)}`}>
                {text}
            </Link>
        );
    }
    if (list.length === 0) return <span className={className}>{text}</span>;
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button type="button" className={className}>
                    {text}
                </button>
            </TooltipTrigger>
            <TooltipContent>{list.map(({ name }) => name).join(", ")}</TooltipContent>
        </Tooltip>
    );
}

function RollupLine({ computeId, state }: { computeId: string; state: Rollup }) {
    return (
        <>
            <RollupBit computeId={computeId} text={state.text} tone={state.tone} list={state.servers} />
            {state.also && (
                <>
                    <span className="sep-dot" />
                    <RollupBit
                        computeId={computeId}
                        text={state.also.text}
                        tone={state.also.tone}
                        list={state.also.servers}
                    />
                </>
            )}
        </>
    );
}

/** "CPU 31%" over a thin bar, which takes the warn colour at or past its Usage Alert level. */
function Meter({
    measure,
    server,
    view,
    levels,
}: {
    measure: Measure;
    server: ComputeServerModel;
    view: ServerView;
    levels: UsageLevels;
}) {
    const value = view[measure];
    const past = value !== undefined && value >= levels[measure];
    // How much is used shows on hover; screen readers hear it with the share, from inside the row's link.
    const amount = measure === "disk" && past ? amountOf(server, "disk") : undefined;
    const label = (
        <span className="cp-m">
            <span className="mlabel">
                {MEASURE_NAMES[measure]}{" "}
                <b className={cn(past && "text-warn-text")}>{value === undefined ? "—" : `${value}%`}</b>
                {amount && <span className="sr-only">, {amount}</span>}
            </span>
            <Progress
                aria-label={MEASURE_NAMES[measure]}
                value={value === undefined ? 0 : Math.min(100, value)}
                tone={past ? "warning" : "neutral"}
            />
        </span>
    );
    if (!amount) return label;
    return (
        <Tooltip>
            <TooltipTrigger asChild>{label}</TooltipTrigger>
            <TooltipContent>{amount}</TooltipContent>
        </Tooltip>
    );
}

/**
 * A Server's name, with the whole name, its address and system on hover: a narrow row cuts the name short, and a
 * Server can share its Compute's name. The name sits inside the row's link, which keyboard focus reaches instead, so
 * screen readers also hear the address and system in its text; the details it opens show both.
 */
function ServerName({ view }: { view: ServerView }) {
    const about = [view.ip, view.system].filter(Boolean).join(" · ");
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="mono">
                    {view.name}
                    {view.ip && <span className="sr-only">, {view.ip}</span>}
                    {view.system && <span className="sr-only">, {view.system}</span>}
                </span>
            </TooltipTrigger>
            <TooltipContent>
                Server {view.name}
                {about && <span className="tip-sub">{about}</span>}
            </TooltipContent>
        </Tooltip>
    );
}

/** One Server: its name and word, size, roles, and CPU, memory and disk; the whole row opens its details. */
function ServerRow({
    computeId,
    server,
    othersUp,
    levels,
}: {
    computeId: string;
    server: ComputeServerModel;
    /** Whether another of the Compute's Servers is up to take a down one's Replicas. */
    othersUp: boolean;
    levels: UsageLevels;
}) {
    const view = serverView(server);
    const status = serverStatus(view, levels);
    const href = `/compute/${computeId}?server=${encodeURIComponent(server.name)}`;
    const about = (
        <>
            <span className="specs">{view.size ?? "Size not reported yet"}</span>
            <RoleChips roles={view.roles} />
        </>
    );
    if (view.state !== "online")
        return (
            <DownRow computeId={computeId} server={server} view={view} href={href} about={about} othersUp={othersUp} />
        );
    return (
        <Link className="cp-srv" href={href}>
            <span className="name">
                <ServerName view={view} />
                <span className="status">
                    <span className={cn("dot", status.tone)} aria-hidden="true" />
                    {status.text}
                </span>
            </span>
            {about}
            {server.resources ? (
                (["cpu", "memory", "disk"] as const).map((measure) => (
                    <Meter key={measure} measure={measure} server={server} view={view} levels={levels} />
                ))
            ) : (
                <span className="nodata">No usage reported right now</span>
            )}
            <IconChevronRight className="chev" aria-hidden="true" />
        </Link>
    );
}

/**
 * A lost or offline Server reports nothing, so it shows no meters: "No data", then what Fastploy knows and what can
 * be done. Its name still opens it, stretched over the row; the actions sit above that link.
 */
function DownRow({
    computeId,
    server,
    view,
    href,
    about,
    othersUp,
}: {
    computeId: string;
    server: ComputeServerModel;
    view: ServerView;
    href: string;
    about: ReactNode;
    othersUp: boolean;
}) {
    const forget = useForgetServer(
        computeId,
        server.name,
        `Removes ${server.name} from this Compute without waiting for it to answer. If the Server comes back, run the cleanup command on it.`,
    );
    const lost = view.state === "lost";
    return (
        <div className="cp-srv lost">
            <span className="name">
                <Link className="cover" href={href}>
                    <ServerName view={view} />
                </Link>
                <span className={cn("status", lost && "danger-text")}>
                    <span className={cn("dot", lost ? "danger" : "warn")} aria-hidden="true" />
                    {lost ? "Lost" : "Offline"}
                </span>
            </span>
            {about}
            <span className="nodata">No data</span>
            <IconChevronRight className="chev" aria-hidden="true" />
            <div className="lost-line">
                <span>{downLine(lost ? "lost" : "offline", othersUp)}</span>
                {server.forgettable && (
                    <span className="acts">
                        <Button size="xs" variant="outline" onClick={() => void forget()}>
                            Forget Server
                        </Button>
                    </span>
                )}
            </div>
        </div>
    );
}

/** The Servers that need a look come first once the list folds: lost, offline, then past a usage level. */
function ordered(servers: ComputeServerModel[], levels: UsageLevels) {
    if (servers.length <= SERVERS_SHOWN + 1) return servers;
    const rank = (server: ComputeServerModel) => {
        const view = serverView(server);
        if (view.state === "lost") return 3;
        if (view.state === "offline") return 2;
        return view.problems.length > 0 || pastLevel(view, levels) ? RANK.warn : RANK.ok;
    };
    return [...servers].sort((a, b) => rank(b) - rank(a));
}

/** Its Projects as chips, capped with "+K" and the rest named in its tooltip. */
function ProjectChips({ projects }: { projects: ComputePage["projects"] }) {
    const shown = projects.slice(0, PROJECTS_SHOWN);
    const rest = projects.slice(PROJECTS_SHOWN);
    return (
        <span className="cp-uses">
            {shown.map((project) => (
                <Link key={project.id} className="chip" href={projectPath(project.id)} title={project.name}>
                    <span>{project.name}</span>
                </Link>
            ))}
            {rest.length > 0 && (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <button type="button" className="chip chip-more">
                            +{rest.length}
                        </button>
                    </TooltipTrigger>
                    <TooltipContent>{rest.map(({ name }) => name).join(", ")}</TooltipContent>
                </Tooltip>
            )}
        </span>
    );
}

/** What a Compute that is not connected says in place of its Servers' state, and the way on. */
function SetupLine({ compute }: { compute: ComputeSummary }) {
    const { label, tone } = describeStatus("compute", compute.status);
    return (
        <span className={cn("status", tone === "destructive" && "danger-text")}>
            <span className={cn("dot", tone === "destructive" ? "danger" : "warn")} aria-hidden="true" />
            {label}
        </span>
    );
}

function SetupActions({ compute }: { compute: ComputeSummary }) {
    return (
        <>
            {compute.status !== "DECOMMISSIONING" && (
                <Button size="sm" asChild>
                    <Link href={`/compute/add?compute=${compute.id}`}>
                        {compute.status === "CONNECTING" ? "Continue setup" : "Reconnect"}
                    </Link>
                </Button>
            )}
            {/* A Compute that connected once is removed from its Settings, like a connected one. */}
            {compute.status !== "UNREACHABLE" && (
                <DisconnectComputeDialog
                    computeId={compute.id}
                    computeName={compute.name}
                    environmentCount={compute.environmentCount}
                    decommissioning={compute.status === "DECOMMISSIONING"}
                >
                    {compute.status === "DECOMMISSIONING" ? (
                        <Button variant="outline" size="sm">
                            View progress
                        </Button>
                    ) : (
                        <Button variant="ghost" size="sm" className="text-danger-text">
                            Remove
                        </Button>
                    )}
                </DisconnectComputeDialog>
            )}
        </>
    );
}

/**
 * "1 Server · 2 Apps · 26 of 289 GB disk used" under a Compute's name. A Compute named as one of its Servers, as the first Server's often is,
 * starts with "Compute", so the head and that Server's row read apart.
 */
function headCounts(compute: ComputeSummary, servers: ComputePage["servers"] | undefined, count: number | undefined) {
    const kind = servers?.some(({ name }) => name === compute.name) ? "Compute" : undefined;
    const disk = servers && diskLine(servers);
    return [kind, count === undefined ? undefined : serversWord(count), plural(compute.appCount, "App"), disk]
        .filter(Boolean)
        .join(" · ");
}

/** A Compute: its head line, then its Servers as rows. */
function ComputeSection({
    compute,
    page,
    levels,
}: {
    compute: ComputeSummary;
    page?: ComputePage;
    levels: UsageLevels;
}) {
    const servers = page?.servers;
    const ready = compute.status === "READY";
    const count = servers?.length ?? compute.serverCount;
    // A Compute without Servers has no failover or state to name: its list says so.
    const known = servers?.length ? servers : undefined;
    const fo = known && failover(known, page?.shortestRoom);
    const state = known && rollup(known.map(serverView), levels);
    return (
        <section className="cp-cmp" aria-label={compute.name}>
            <div className="cp-cmp-head">
                <span className="mark lg">
                    <ProductIcon.compute aria-hidden="true" />
                </span>
                <div className="grow">
                    <h2>
                        <Link href={`/compute/${compute.id}`} title={compute.name}>
                            {compute.name}
                        </Link>
                    </h2>
                    <div className="cp-meta">
                        <span>{headCounts(compute, servers, count)}</span>
                        {!ready ? (
                            <>
                                <span className="sep-dot" />
                                <SetupLine compute={compute} />
                            </>
                        ) : servers === undefined && compute.serverCount !== 0 ? (
                            // Holds the line the failover and state take, so the section does not move when they come.
                            <>
                                <span className="sep-dot" />
                                <Skeleton className="cp-meta-wait" />
                            </>
                        ) : (
                            fo &&
                            state && (
                                <>
                                    <span className="sep-dot" />
                                    <FailoverTerm state={fo} />
                                    <span className="sep-dot" />
                                    <RollupLine computeId={compute.id} state={state} />
                                </>
                            )
                        )}
                    </div>
                </div>
                <div className="actions">
                    {page && page.projects.length > 0 && <ProjectChips projects={page.projects} />}
                    {!ready && <SetupActions compute={compute} />}
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Link
                                className="icon-btn sm"
                                href={`/compute/${compute.id}?tabName=settings`}
                                aria-label={`${compute.name} settings`}
                            >
                                <IconSettingsFilled aria-hidden="true" />
                            </Link>
                        </TooltipTrigger>
                        <TooltipContent>Compute settings</TooltipContent>
                    </Tooltip>
                </div>
            </div>
            <ServerRows compute={compute} page={page} levels={levels} />
        </section>
    );
}

function ServerRows({ compute, page, levels }: { compute: ComputeSummary; page?: ComputePage; levels: UsageLevels }) {
    if (!page) {
        return (
            <div className="list-group" role="status" aria-label={`Loading ${compute.name}'s Servers`}>
                {SKELETON_ROWS.slice(0, Math.min(Math.max(compute.serverCount ?? 1, 1), SERVERS_SHOWN)).map((row) => (
                    <Skeleton key={row} className="cp-skel-line" />
                ))}
            </div>
        );
    }
    if (!page.servers) {
        // Only a Compute being removed answers without its Servers.
        return <div className="list-group cp-none">Its Servers are being cleaned and removed.</div>;
    }
    if (page.servers.length === 0) {
        return (
            <div className="list-group cp-none">
                {compute.status === "CONNECTING" ? (
                    "Waiting for its first Server to connect."
                ) : (
                    <>
                        No Servers yet.{" "}
                        <Link className="link" href={`/compute/add?compute=${compute.id}`}>
                            Add a Server
                        </Link>
                    </>
                )}
            </div>
        );
    }
    return (
        <div className="list-group">
            <MoreRows
                limit={SERVERS_SHOWN}
                noun="Servers"
                rows={ordered(page.servers, levels).map((server) => (
                    <ServerRow
                        key={server.name}
                        computeId={compute.id}
                        server={server}
                        othersUp={page.servers?.some((other) => other.connected && other.name !== server.name) ?? false}
                        levels={levels}
                    />
                ))}
            />
        </div>
    );
}

/** Every Compute as a section, its Servers as rows. */
export default function ComputeOverview({
    computes,
    pages,
    levels,
}: {
    computes: ComputeSummary[];
    pages: Map<string, ComputePage>;
    levels: UsageLevels;
}) {
    if (computes.length === 0) return <FirstRun />;
    return (
        <div>
            {computes.map((compute) => (
                <ComputeSection key={compute.id} compute={compute} page={pages.get(compute.id)} levels={levels} />
            ))}
        </div>
    );
}

/** The page's line: the worst Server state across every Compute, then "4 Servers · 17 Apps". */
export function FleetLine({
    computes,
    pages,
    levels,
}: {
    computes: ComputeSummary[];
    pages: Map<string, ComputePage>;
    levels: UsageLevels;
}) {
    if (computes.length === 0) return "No Servers yet";
    const loaded = computes.every(({ id }) => pages.has(id));
    const all = computes.flatMap(({ id }) => pages.get(id)?.servers ?? []);
    const servers = computes.reduce(
        (sum, compute) => sum + (pages.get(compute.id)?.servers?.length ?? compute.serverCount ?? 0),
        0,
    );
    const apps = computes.reduce((sum, { appCount }) => sum + appCount, 0);
    const counts = (
        <span>{[serversWord(servers), plural(apps, "App"), diskLine(all)].filter(Boolean).join(" · ")}</span>
    );
    if (!loaded || all.length === 0) return counts;
    const state = rollup(all.map(serverView), levels);
    const parts = [
        <span key="state" className="cp-fleet-state">
            {state.tone === "ok" ? (
                <span className="status">
                    <span className="dot ok" aria-hidden="true" />
                    {state.text}
                </span>
            ) : (
                <span className={cn(state.tone === "danger" ? "text-danger-text" : "text-warn-text")}>
                    {state.text}
                </span>
            )}
        </span>,
        ...(state.also
            ? [
                  <span key="also" className={state.also.tone === "danger" ? "text-danger-text" : "text-warn-text"}>
                      {state.also.text}
                  </span>,
              ]
            : []),
        <Fragment key="counts">{counts}</Fragment>,
    ];
    return parts.map((part, index) => (
        <Fragment key={part.key}>
            {index > 0 && <span className="sep-dot" />}
            {part}
        </Fragment>
    ));
}

/** No Compute yet: one action, the three things that happen, the short requirements. */
function FirstRun() {
    return (
        <div className="empty cp-first-run">
            <svg className="art" width="96" height="64" viewBox="0 0 96 64" aria-hidden="true">
                <rect x="18" y="6" width="60" height="16" rx="4" fill="none" stroke="currentColor" />
                <rect
                    x="18"
                    y="26"
                    width="60"
                    height="16"
                    rx="4"
                    fill="none"
                    stroke="currentColor"
                    strokeDasharray="3 3"
                />
                <rect
                    x="18"
                    y="46"
                    width="60"
                    height="12"
                    rx="4"
                    fill="none"
                    stroke="currentColor"
                    strokeDasharray="3 3"
                />
                <circle cx="28" cy="14" r="2" fill="currentColor" />
                <path d="M60 14h10" stroke="currentColor" />
            </svg>
            <h3>Connect your first Server</h3>
            <p>Fastploy runs your Apps on Servers you own. It takes about 2 minutes.</p>
            <ol className="cp-first-steps">
                <li>
                    <span className="t">Bring a Server</span>
                    <span className="d">From any hosting provider, or your own hardware.</span>
                </li>
                <li>
                    <span className="t">Run one command</span>
                    <span className="d">On the Server, with a setup code. Fastploy installs the rest.</span>
                </li>
                <li>
                    <span className="t">Deploy</span>
                    <span className="d">Create a Project and deploy an App from GitHub or an image.</span>
                </li>
            </ol>
            <Button asChild>
                <Link href="/compute/add">
                    <IconCirclePlusFilled aria-hidden="true" />
                    Add your first Server
                </Link>
            </Button>
            <div className="cp-first-reqs">
                <span>
                    <IconDeviceDesktopFilled aria-hidden="true" />
                    Ubuntu 24.04 or 26.04 on amd64 or arm64, root access
                </span>
                <span>
                    <ProductIcon.cpu aria-hidden="true" />2 CPUs, 4 GB memory, 30 GiB free disk
                </span>
                <Link className="link" href="/compute/add">
                    All requirements
                </Link>
            </div>
        </div>
    );
}
