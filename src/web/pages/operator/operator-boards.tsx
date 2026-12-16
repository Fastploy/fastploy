import { IconHistory } from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import { computeFleetStatus } from "@/shared/status/compute";
import EmptyState from "@/web/components/custom/empty-state";
import { MoreRows } from "@/web/components/custom/more-rows";
import { Link } from "@/web/components/ui/link";
import { ListRowGroup } from "@/web/components/ui/list-row";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import {
    type AnswerTone,
    ComputeState,
    ConsoleHead,
    ConsoleSection,
    Dots,
    Flag,
    GroupLabel,
    Kv,
    RowMark,
    Tip,
    When,
} from "./console-ui";
import { COMPUTE_STATES, computeStateOf } from "./operator-tables";
import { AuditAction } from "./operator-ui";

type Overview = OutputOf<typeof appContracts.getOperatorOverview>;
type Health = OutputOf<typeof appContracts.getOperatorHealth>;
type ComputeRow = OutputOf<typeof appContracts.listOperatorComputes>[number];
type StatusCount = { status: string; count: number };

const fmt = (count: number) => count.toLocaleString("en");
const plural = (count: number, word: string) => `${fmt(count)} ${word}${count === 1 ? "" : "s"}`;

/**
 * The Overview's title: whether every Compute is connected, in the words of the counts below it and of each
 * Organization's own Overview. What needs attention wins, then what is still connecting, then all good.
 */
function fleetAnswer(items: StatusCount[]): { title: string; tone: AnswerTone | null } {
    const { total, connected: ready, attentionLine } = computeFleetStatus(items);
    if (total === 0) return { title: "No Compute connected yet", tone: null };
    if (attentionLine) return { title: attentionLine, tone: "danger" };
    if (ready === total)
        return { title: total === 1 ? "Compute connected" : `All ${fmt(total)} Compute connected`, tone: "ok" };
    return { title: `${fmt(ready)} of ${fmt(total)} Compute connected`, tone: "busy" };
}

/** Each Compute state with its count, linking to the Compute list filtered to it; none when nothing is connected. */
function ComputeCounts({ items }: { items: StatusCount[] }) {
    const counts = COMPUTE_STATES.map((state) => ({
        ...state,
        count: items.filter((item) => computeStateOf(item.status) === state.value).reduce((sum, i) => sum + i.count, 0),
    })).filter((state) => state.count > 0);
    if (!counts.length)
        return (
            <ListRowGroup>
                <Kv label={<span className="op-off">No Compute connected</span>} value="" />
            </ListRowGroup>
        );
    return (
        <ListRowGroup>
            {counts.map((state) => (
                <Kv
                    key={state.value}
                    label={<ComputeState status={state.status} />}
                    value={fmt(state.count)}
                    href={`/operator/computes?status=${state.value}`}
                />
            ))}
        </ListRowGroup>
    );
}

const NOT_CONNECTED_ORDER = ["attention", "pending", "removing"] as const;

/** A Compute that is not connected: which Organization, what is wrong and for how long. */
function NotConnectedRow({ compute }: { compute: ComputeRow }) {
    const state = computeStateOf(compute.status);
    return (
        <div className="op-attn">
            <RowMark kind={state === "attention" ? "danger" : state === "removing" ? "removing" : "pending"} />
            <div className="min-w-0">
                <div className="op-what">
                    {compute.name} <span className="op-muted">· {compute.organizationName}</span>
                </div>
                <div className="op-next">
                    {state === "attention" ? (
                        <>
                            Fastploy can't reach its cluster · last seen <When at={compute.agentLastSeenAt} />
                        </>
                    ) : state === "removing" ? (
                        "Removing · its Servers are being cleaned"
                    ) : (
                        "Setup pending · its first Server hasn't connected yet"
                    )}
                </div>
            </div>
            <div className="op-end">
                <span className="op-time">{compute.nodes ? plural(compute.nodes, "Server") : ""}</span>
            </div>
        </div>
    );
}

/** The console's Overview: the fleet's answer, the Compute that are not connected, what staff changed lately. */
export function OverviewBoard({ overview, computes }: { overview: Overview; computes?: ComputeRow[] }) {
    const { counts } = overview;
    const answer = fleetAnswer(overview.computeStatus);
    const notConnected = (computes ?? [])
        .filter((compute) => computeStateOf(compute.status) !== "connected")
        .sort(
            (a, b) =>
                NOT_CONNECTED_ORDER.indexOf(computeStateOf(a.status) as (typeof NOT_CONNECTED_ORDER)[number]) -
                NOT_CONNECTED_ORDER.indexOf(computeStateOf(b.status) as (typeof NOT_CONNECTED_ORDER)[number]),
        );
    // Recent activity leaves out the 2FA confirmations, which only say that a change was confirmed.
    const events = overview.recentAudit.filter((event) => !event.action.startsWith("operator.step_up"));
    return (
        <>
            <ConsoleHead
                tone={answer.tone}
                title={answer.title}
                sub={
                    <Dots
                        items={[
                            counts.suspendedOrganizations > 0 &&
                                `${plural(counts.suspendedOrganizations, "Organization")} suspended`,
                            counts.bannedUsers > 0 && `${plural(counts.bannedUsers, "user")} suspended`,
                            plural(counts.activeSessions, "active session"),
                        ]}
                    />
                }
            />
            <div className="op-cols">
                <div className="op-col">
                    {notConnected.length > 0 && (
                        <ConsoleSection
                            title="Not connected"
                            count={fmt(notConnected.length)}
                            actions={
                                <Link href="/operator/computes" className="btn btn-ghost btn-sm">
                                    All Compute
                                </Link>
                            }
                        >
                            <ListRowGroup>
                                <MoreRows
                                    limit={5}
                                    rows={notConnected.map((compute) => (
                                        <NotConnectedRow key={compute.id} compute={compute} />
                                    ))}
                                />
                            </ListRowGroup>
                        </ConsoleSection>
                    )}
                    <ConsoleSection
                        title="Recent activity"
                        actions={
                            events.length > 0 && (
                                <Link href="/operator/audit" className="btn btn-ghost btn-sm">
                                    View all
                                </Link>
                            )
                        }
                    >
                        {events.length ? (
                            <ListRowGroup>
                                {events.map((event) => (
                                    <div key={event.id} className="op-attn">
                                        <RowMark kind={event.outcome === "SUCCESS" ? "done" : "failed"} />
                                        <div className="min-w-0">
                                            <div className="op-what">
                                                <AuditAction action={event.action} />
                                            </div>
                                            <div className="op-next" title={event.actorEmail ?? undefined}>
                                                {event.actorEmail ?? "System"}
                                                {event.reason ? ` · ${event.reason}` : ""}
                                            </div>
                                        </div>
                                        <div className="op-end">
                                            {event.outcome !== "SUCCESS" && (
                                                <span className="status danger-text">
                                                    {event.outcome === "DENIED" ? "Denied" : "Failed"}
                                                </span>
                                            )}
                                            <span className="op-time">
                                                <When at={event.createdAt} />
                                            </span>
                                        </div>
                                    </div>
                                ))}
                            </ListRowGroup>
                        ) : (
                            <EmptyState icon={IconHistory} size="sm" title="No activity yet" />
                        )}
                    </ConsoleSection>
                </div>
                <aside className="op-col">
                    <ConsoleSection title="Platform">
                        <ListRowGroup>
                            <Kv
                                label="Organizations"
                                value={fmt(counts.organizations)}
                                href="/operator/organizations"
                            />
                            <Kv label="Users" value={fmt(counts.users)} href="/operator/users" />
                            <Kv label="Active Servers" value={fmt(counts.activeServers)} />
                            <Kv label="Projects" value={fmt(counts.projects)} />
                            <Kv label="Apps" value={fmt(counts.apps)} />
                        </ListRowGroup>
                    </ConsoleSection>
                    <ConsoleSection title="Compute" count={counts.computes > 0 ? fmt(counts.computes) : undefined}>
                        <ComputeCounts items={overview.computeStatus} />
                    </ConsoleSection>
                </aside>
            </div>
        </>
    );
}

const SLOW_MS = 100;
const VERY_SLOW_MS = 250;

/** Platform health's title: the first thing that is wrong, or that nothing is. */
function healthAnswer(health: Health): { title: string; tone: AnswerTone } {
    const missing = health.config.filter((item) => !item.configured).length;
    const computes = health.computeHealth.reduce((sum, { count }) => sum + count, 0);
    const notReady = health.computeHealth
        .filter((item) => computeStateOf(item.status) !== "connected")
        .reduce((sum, { count }) => sum + count, 0);
    if (missing > 0) return { title: `${plural(missing, "required setting")} missing`, tone: "danger" };
    if (health.worker?.gatewayDown) return { title: "The worker cannot reach any Compute", tone: "danger" };
    if (health.database.latencyMs >= VERY_SLOW_MS) return { title: "The database is slow", tone: "danger" };
    if (notReady > 0) return { title: `${fmt(notReady)} of ${fmt(computes)} Compute not connected`, tone: "warn" };
    if (health.database.latencyMs >= SLOW_MS) return { title: "The database is slower than usual", tone: "warn" };
    return { title: "Everything is healthy", tone: "ok" };
}

function latencyTone(latencyMs: number) {
    if (latencyMs >= VERY_SLOW_MS) return "danger-text";
    return latencyMs >= SLOW_MS ? "warn-text" : undefined;
}

/**
 * The worker's last heartbeat, and whether it reaches the API's Agent gateway, its way to every Compute: a restart of
 * the API takes it away for seconds, and past two minutes the worker cannot reach any Compute.
 */
function WorkerRows({ worker }: { worker: Health["worker"] }) {
    const { formatDateTime } = useDateFormat();
    if (!worker) return <Kv label="Worker" value={<Flag ok={false} yes="Running" no="Missing" />} plain />;
    const since = worker.gatewayUnreachableSince;
    return (
        <>
            <Kv label="Worker heartbeat" value={formatDateTime(worker.beatAt, true)} />
            <Kv
                label={
                    <Tip tip="The worker reaches every Compute through the API's Agent gateway">
                        <span>Agent gateway, from the worker</span>
                    </Tip>
                }
                plain
                value={
                    since ? (
                        <span className={worker.gatewayDown ? "chip chip-danger" : "chip chip-warn"}>
                            Unreachable since {formatDateTime(since, true)}
                        </span>
                    ) : (
                        <Flag ok yes="Reachable" no="Unreachable" />
                    )
                }
            />
        </>
    );
}

/** Platform health: the answer, then what it was read from. Nothing to press here. */
export function HealthBoard({ health }: { health: Health }) {
    const { formatDateTime } = useDateFormat();
    const answer = healthAnswer(health);
    const computes = health.computeHealth.reduce((sum, { count }) => sum + count, 0);
    return (
        <>
            <ConsoleHead
                tone={answer.tone}
                title={answer.title}
                sub={`Checked ${formatDateTime(health.generatedAt, true)}`}
            />
            <div className="op-cols op-even">
                <ConsoleSection title="Control plane">
                    <ListRowGroup>
                        <Kv
                            label="Database round trip"
                            value={
                                <span className={latencyTone(health.database.latencyMs)}>
                                    {health.database.latencyMs} ms
                                </span>
                            }
                        />
                        <WorkerRows worker={health.worker} />
                        <GroupLabel>Required settings</GroupLabel>
                        {health.config.map((item) => (
                            <Kv
                                key={item.key}
                                label={<span className="op-key">{item.key}</span>}
                                plain
                                value={<Flag ok={item.configured} yes="Configured" no="Missing" />}
                            />
                        ))}
                    </ListRowGroup>
                </ConsoleSection>
                <ConsoleSection title="Compute" count={computes > 0 ? fmt(computes) : undefined}>
                    <ComputeCounts items={health.computeHealth} />
                </ConsoleSection>
            </div>
        </>
    );
}
