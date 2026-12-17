import {
    IconAlertCircle,
    IconAlertTriangle,
    IconChevronDown,
    IconChevronRight,
    IconInfoCircle,
} from "@tabler/icons-react";
import { Fragment, useState } from "react";
import type { ServerInstallState } from "@/shared/agent-protocol/v1/enroll";
import { computeContracts } from "@/shared/contracts/app/compute";
import { formatMetricBytes } from "@/shared/format/number";
import type { ComputeNodeLifecycleModel, ComputeServerModel } from "@/shared/model/compute-management.model";
import { type ServerRole, serverRolesDescription, serverRolesLabel } from "@/shared/model/server-info.model";
import { diskUsage } from "@/shared/utils/disk-usage.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Progress } from "@/web/components/ui/progress";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/web/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog, useInputDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { RemoveServerDialog } from "../compute-dialogs";
import { CleanupCommand } from "../compute-removal-content";
import {
    healthProblems,
    MEASURE_NAMES,
    type Measure,
    type ServerView,
    serverStatus,
    serverView,
    type UsageLevels,
} from "../compute-view.utils";
import { installBadges } from "../server-install-steps";
import { ServerRolesSelect } from "../server-roles-select";
import { UnfinishedInstall } from "../unfinished-install";
import { useTerminalServers } from "./security-queries";
import { OpenTerminalButton } from "./terminal-sessions";

type TerminalServer = { id: string; name: string };

const MEASURES: Measure[] = ["cpu", "memory", "disk"];

const PHONE_COLUMNS = 3;

/**
 * The Compute's Servers as columns, each its state, size and roles over its CPU, memory and disk, and those still
 * installing or being removed after them. A column opens the Server's details, which `?server=` names.
 */
export default function ComputeServers({
    computeId,
    servers,
    lifecycleNodes,
    levels,
    openServer,
    onOpenServer,
}: {
    computeId: string;
    servers: ComputeServerModel[];
    lifecycleNodes: ComputeNodeLifecycleModel[];
    levels: UsageLevels;
    openServer?: string;
    onOpenServer: (name: string | undefined) => void;
}) {
    // The Servers a terminal can open on; none while the Server terminal is off.
    const terminalServers = useTerminalServers(computeId);
    const pending = lifecycleNodes.filter(
        (node) => !servers.some((server) => server.name === node.name) && node.status !== "ACTIVE",
    );
    const lifecycleByName = new Map(lifecycleNodes.map((node) => [node.name, node]));
    const open = servers.find(({ name }) => name === openServer);
    const count = servers.length + pending.length;
    // A phone shows the first three columns, then "Show all", as a list does; side by side they fit everywhere else.
    const [shown, setShown] = useState(false);
    const folds = count > PHONE_COLUMNS + 1;

    return (
        <>
            <div className={cn("cp-res", count === 1 && "one", count > 6 && "many", folds && !shown && "folded")}>
                {servers.map((server) => (
                    <ServerColumn
                        key={server.name}
                        computeId={computeId}
                        server={server}
                        levels={levels}
                        removal={lifecycleByName.get(server.name)}
                        onOpen={() => onOpenServer(server.name)}
                    />
                ))}
                {pending.map((node) =>
                    node.install ? (
                        <InstallColumn key={node.name} computeId={computeId} name={node.name} install={node.install} />
                    ) : (
                        <CleanupColumn key={node.name} computeId={computeId} node={node} />
                    ),
                )}
            </div>
            {folds && (
                <div className={cn("more-row cp-res-more", shown && "open")}>
                    <button
                        type="button"
                        className="focus-visible:focus-ring-inset"
                        aria-expanded={shown}
                        onClick={() => setShown(!shown)}
                    >
                        <IconChevronDown aria-hidden="true" />
                        <span>{shown ? "Show fewer" : `Show all ${count} Servers`}</span>
                    </button>
                </div>
            )}
            <ServerDrawer
                computeId={computeId}
                server={open}
                levels={levels}
                lifecycle={open && lifecycleByName.get(open.name)}
                terminal={open && terminalServers.find(({ name }) => name === open.name)}
                onClose={() => onOpenServer(undefined)}
            />
        </>
    );
}

/** The name, its state word, its size and roles: the head of a column and of the drawer. */
function ServerHead({ view, levels }: { view: ServerView; levels: UsageLevels }) {
    const status = serverStatus(view, levels);
    return (
        <>
            <span className="cp-srv-id">
                <span className={cn("dot", status.tone)} aria-hidden="true" />
                <span className="mono" title={view.name}>
                    {view.name}
                </span>
                <span className={cn("cp-srv-state", status.tone === "danger" && "text-danger-text")}>
                    {status.text}
                </span>
            </span>
            <IconChevronRight aria-hidden="true" />
            <span className="cp-srv-meta">
                <span className="specs">{view.size ?? "Size not reported yet"}</span>
                <RoleChips roles={view.roles} />
            </span>
        </>
    );
}

export function RoleChips({ roles }: { roles: ServerRole[] }) {
    if (roles.length === 0) return <span className="chip">No role</span>;
    return (
        <span className="cp-roles">
            {serverRolesLabel(roles)
                .split(" · ")
                .map((role) => (
                    <span key={role} className="chip">
                        {role}
                    </span>
                ))}
        </span>
    );
}

/** "CPU ▬▬▬ 31%": a measure's bar, in the warn colour at or past its Usage Alert level. */
function MeterRow({ measure, view, levels }: { measure: Measure; view: ServerView; levels: UsageLevels }) {
    const value = view[measure];
    const past = value !== undefined && value >= levels[measure];
    return (
        <div className="cp-meter-row">
            <span>{MEASURE_NAMES[measure]}</span>
            <Progress
                aria-label={MEASURE_NAMES[measure]}
                value={value === undefined ? 0 : Math.min(100, value)}
                tone={past ? "warning" : "neutral"}
            />
            <span className={cn("tnum", past && "text-warn-text")}>{value === undefined ? "—" : `${value}%`}</span>
        </div>
    );
}

/**
 * Why the last removal of a Server that is still here stopped: a drain that could not finish leaves the Server
 * serving and taking Apps, with the reason kept until it is dismissed.
 */
function RemovalNote({ computeId, name, error }: { computeId: string; name: string; error: string }) {
    const keepServer = useApiMutation(computeContracts.keepServer);
    return (
        <div className="cp-srv-note">
            <span>Removal stopped: {error}</span>
            <Button
                variant="ghost"
                size="xs"
                onClick={() => keepServer.mutate({ params: { computeId }, body: { server: name } })}
            >
                Dismiss
            </Button>
        </div>
    );
}

function ServerColumn({
    computeId,
    server,
    levels,
    removal,
    onOpen,
}: {
    computeId: string;
    server: ComputeServerModel;
    levels: UsageLevels;
    removal?: ComputeNodeLifecycleModel;
    onOpen: () => void;
}) {
    const view = serverView(server);
    const reporting = view.state === "online" && server.resources;
    return (
        <div className={cn("cp-srv-col", view.state === "lost" && "is-lost")}>
            <button
                type="button"
                className="cp-srv-col-head focus-visible:focus-ring-inset"
                onClick={onOpen}
                aria-label={`${server.name} details`}
            >
                <ServerHead view={view} levels={levels} />
            </button>
            {removal?.lastError && <RemovalNote computeId={computeId} name={server.name} error={removal.lastError} />}
            <div className="cp-srv-body">
                {view.state !== "online" && (
                    <div className="cp-srv-gone">
                        <b>{view.state === "lost" ? "Lost" : "Offline"}</b>
                        {view.state === "lost"
                            ? "Its Replicas are replaced on the other Servers until it is back."
                            : "Fastploy has not heard from it. It counts as lost after 5 minutes."}
                    </div>
                )}
            </div>
            {reporting ? (
                <div className="cp-srv-meters">
                    {MEASURES.map((measure) => (
                        <MeterRow key={measure} measure={measure} view={view} levels={levels} />
                    ))}
                </div>
            ) : (
                <div className="cp-srv-meters none">No data</div>
            )}
        </div>
    );
}

/** A Server whose install has not finished: it is in the Compute, but runs nothing yet. */
function InstallColumn({ computeId, name, install }: { computeId: string; name: string; install: ServerInstallState }) {
    const { label } = installBadges[install.state];
    return (
        <div className="cp-srv-col">
            <div className="cp-srv-col-head static">
                <span className="cp-srv-id">
                    <span className={cn("dot", install.state === "FAILED" ? "danger" : "warn")} aria-hidden="true" />
                    <span className="mono" title={name}>
                        {name}
                    </span>
                    <span className="cp-srv-state">{label}</span>
                </span>
            </div>
            <div className="cp-srv-gone">
                <UnfinishedInstall install={install} />
                <div className="cp-srv-acts">
                    <RemoveServerDialog computeId={computeId} serverName={name}>
                        <Button variant="outline" size="xs">
                            Remove Server
                        </Button>
                    </RemoveServerDialog>
                </div>
            </div>
        </div>
    );
}

/** Asks for the Server's name, then removes it from the Compute without waiting for it to answer. */
export function useForgetServer(computeId: string, name: string, description: string) {
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    const forgetServer = useApiMutation(computeContracts.forgetServer, { problems: "caller" });
    return async () => {
        const confirmation = await openInputDialog({
            title: `Forget ${name}?`,
            description,
            confirmationValue: name,
            placeholder: name,
            destructive: true,
            okButton: "Forget Server",
        });
        if (!confirmation) return;
        await Toast.fromMutation(
            () => forgetServer.mutateAsync({ params: { computeId }, body: { server: name, confirmation } }),
            "Server forgotten",
        );
    };
}

/** Where a removal is: moving the Server's Apps off, removing its software, finalizing, or failed. */
function cleanupLabel(node: ComputeNodeLifecycleModel) {
    if (node.status === "ERROR") return "Cleanup failed";
    if (node.phase === "DRAIN") return "Moving Apps";
    return node.phase === "FINALIZE" ? "Finalizing" : "Removing";
}

function CleanupColumn({ computeId, node }: { computeId: string; node: ComputeNodeLifecycleModel }) {
    const retryCleanup = useApiMutation(computeContracts.retryServerCleanup, { problems: "caller" });
    const keepServer = useApiMutation(computeContracts.keepServer, { problems: "caller" });
    const failed = node.status === "ERROR";
    // Fastploy still moves its Apps, Volumes and Cron jobs off; the Server serves until they have moved.
    const draining = node.phase === "DRAIN";
    const onServer = { params: { computeId }, body: { server: node.name } };
    const forget = useForgetServer(
        computeId,
        node.name,
        `Disconnects ${node.name} from Fastploy. Run the cleanup command to remove the software.`,
    );
    return (
        <div className="cp-srv-col is-removing">
            <div className="cp-srv-col-head static">
                <span className="cp-srv-id">
                    <span className={cn("dot", failed ? "danger" : "warn")} aria-hidden="true" />
                    <span className="mono" title={node.name}>
                        {node.name}
                    </span>
                    <span className={cn("cp-srv-state", failed && "text-danger-text")}>{cleanupLabel(node)}</span>
                </span>
            </div>
            <div className="cp-srv-gone">
                {draining && node.waitingFor && <span>{node.waitingFor}</span>}
                {node.lastError && <span className="text-danger-text">{node.lastError}</span>}
                {failed && <CleanupCommand />}
                <div className="cp-srv-acts">
                    {draining && (
                        <Button
                            variant="outline"
                            size="xs"
                            onClick={() =>
                                void Toast.fromMutation(() => keepServer.mutateAsync(onServer), "Server kept")
                            }
                        >
                            Keep Server
                        </Button>
                    )}
                    {failed && node.phase && (
                        <Button
                            variant="outline"
                            size="xs"
                            onClick={() =>
                                void Toast.fromMutation(() => retryCleanup.mutateAsync(onServer), "Cleanup restarted")
                            }
                        >
                            Retry
                        </Button>
                    )}
                    {failed && !node.phase && (
                        <RemoveServerDialog computeId={computeId} serverName={node.name}>
                            <Button variant="outline" size="xs">
                                Remove again
                            </Button>
                        </RemoveServerDialog>
                    )}
                    {!draining && (
                        <Button variant="destructive" size="xs" onClick={() => void forget()}>
                            Forget
                        </Button>
                    )}
                </div>
            </div>
        </div>
    );
}

/**
 * What a role change moves, as the change does it on the server: a Server that gives up Apps has its Apps start on
 * other Apps Servers first; one that gives up Web traffic leaves the Compute's DNS, and Apps keeping the visitor's
 * address on a public port move once resolvers forgot it.
 */
function roleChangeDescription(from: readonly ServerRole[], to: readonly ServerRole[]) {
    const lost = (role: ServerRole) => from.includes(role) && !to.includes(role);
    return [
        serverRolesDescription(to),
        lost("general") && "Its Apps start on other Apps Servers first, then stop here.",
        lost("ingress") && "It leaves the Compute's DNS first, so visitors go to the other Web traffic Servers.",
    ]
        .filter(Boolean)
        .join(" ");
}

function ServerRoleField({ computeId, server }: { computeId: string; server: ComputeServerModel }) {
    const confirm = useConfirmDialog((state) => state.openConfirmDialog);
    const setServerRoles = useApiMutation(computeContracts.setServerRoles, { problems: "caller" });
    const id = `server-roles-${server.name}`;
    const change = async (roles: ServerRole[]) => {
        if (roles.join() === server.roles.join()) return;
        const confirmed = await confirm({
            title: `Change ${server.name} to ${serverRolesLabel(roles)}?`,
            description: roleChangeDescription(server.roles, roles),
            okButton: "Change roles",
        });
        if (!confirmed) return;
        await Toast.fromMutation(
            () => setServerRoles.mutateAsync({ params: { computeId }, body: { server: server.name, roles } }),
            "Roles changed",
            "Changing roles…",
        );
    };
    return (
        <div className="field">
            <label htmlFor={id} className="label">
                Roles
                <Tooltip>
                    <TooltipTrigger asChild>
                        <button type="button" className="help-dot" aria-label="About roles">
                            <IconInfoCircle aria-hidden="true" />
                        </button>
                    </TooltipTrigger>
                    <TooltipContent>
                        A Server runs Apps or Builds, not both
                        <span className="tip-sub">Web traffic goes with either, or alone.</span>
                    </TooltipContent>
                </Tooltip>
            </label>
            <ServerRolesSelect id={id} value={server.roles} onChange={(roles) => void change(roles)} />
            <span className="hint">{serverRolesDescription(server.roles)}</span>
        </div>
    );
}

const unknown = "Not reported yet";

/** The Server's facts, as its Agent reported them at its last hello and heartbeat. */
function serverFacts(server: ComputeServerModel, view: ServerView) {
    const problems = healthProblems(server);
    return [
        ["Health", problems.length ? problems.join(", ") : "OK"],
        ["Address", server.ip ?? unknown],
        ["System", view.system ?? unknown],
        ["CPU", server.cpuMillis === null ? unknown : `${server.cpuMillis / 1000} cores`],
        ["Memory", server.memoryBytes === null ? unknown : formatMetricBytes(server.memoryBytes)],
        ["Kernel", server.kernelVersion ?? unknown],
        ["Containers", server.containerdVersion ? `containerd ${server.containerdVersion}` : "Not set up yet"],
    ] as const;
}

/** "11.2 of 32 GB" beside a measure, from what the Server reports. */
function amountOf(server: ComputeServerModel, measure: Measure) {
    const { resources } = server;
    if (!resources) return undefined;
    if (measure === "cpu") return `${Number(resources.cpuUsage.toFixed(2))} of ${resources.cpuCapacity} cores`;
    if (measure === "memory")
        return `${formatMetricBytes(resources.ramUsage)} of ${formatMetricBytes(resources.ramCapacity)}`;
    if (!resources.diskUsageCapacity) return undefined;
    const disk = diskUsage(resources);
    return `${formatMetricBytes(disk.used)} of ${formatMetricBytes(disk.capacity)}`;
}

/** What needs doing, in one line: a lost Server, a stopped removal, a health problem, or a measure past its level. */
const MEASURE_ADVICE: Record<Measure, (name: string) => string> = {
    cpu: (name) => `Its Apps may slow down: move some to another Server or give ${name} more CPU.`,
    memory: (name) => `Lower the Apps' memory, or give ${name} more.`,
    disk: (name) => `Free space or give ${name} a larger disk.`,
};

type Advice = { tone: "warn" | "danger"; what: string; next?: string };

function advice(
    server: ComputeServerModel,
    view: ServerView,
    levels: UsageLevels,
    lifecycle?: ComputeNodeLifecycleModel,
): Advice | undefined {
    if (view.state === "lost")
        return {
            tone: "danger",
            what: `${server.name} is lost`,
            next: "Its Replicas run on the other Servers until it is back. If it is gone for good, forget it.",
        };
    if (view.state === "offline")
        return {
            tone: "warn",
            what: `Fastploy can't reach ${server.name}`,
            next: "It counts as lost after 5 minutes, and its Replicas start on the other Servers.",
        };
    if (lifecycle?.lastError) return { tone: "danger", what: "Removal stopped", next: lifecycle.lastError };
    const problems = healthProblems(server);
    if (problems.length)
        return { tone: "warn", what: problems.join(", "), next: "Fastploy reports this from the Server's Agent." };
    const { measure } = serverStatus(view, levels);
    if (!measure) return undefined;
    const amount = measure === "cpu" ? undefined : amountOf(server, measure);
    const used = measure === "disk" ? "full" : "used";
    return {
        tone: "warn",
        what: `${MEASURE_NAMES[measure]} ${view[measure]}% ${used}${amount ? `, ${amount}` : ""}. ${MEASURE_ADVICE[measure](server.name)}`,
    };
}

function ServerDrawer({
    computeId,
    server,
    levels,
    lifecycle,
    terminal,
    onClose,
}: {
    computeId: string;
    server?: ComputeServerModel;
    levels: UsageLevels;
    lifecycle?: ComputeNodeLifecycleModel;
    terminal?: TerminalServer;
    onClose: () => void;
}) {
    return (
        <Sheet open={server !== undefined} onOpenChange={(open) => !open && onClose()}>
            <SheetContent aria-describedby={undefined} className="compute">
                {server && (
                    <ServerDetails
                        computeId={computeId}
                        server={server}
                        levels={levels}
                        lifecycle={lifecycle}
                        terminal={terminal}
                    />
                )}
            </SheetContent>
        </Sheet>
    );
}

function ServerDetails({
    computeId,
    server,
    levels,
    lifecycle,
    terminal,
}: {
    computeId: string;
    server: ComputeServerModel;
    levels: UsageLevels;
    lifecycle?: ComputeNodeLifecycleModel;
    terminal?: TerminalServer;
}) {
    const view = serverView(server);
    const status = serverStatus(view, levels);
    const note = advice(server, view, levels, lifecycle);
    const forget = useForgetServer(
        computeId,
        server.name,
        `Removes ${server.name} from this Compute without waiting for it to answer. If the Server comes back, run the cleanup command on it.`,
    );
    return (
        <>
            <SheetHeader
                className="items-center"
                leading={
                    <span className="mark">
                        <ProductIcon.server aria-hidden="true" />
                    </span>
                }
                actions={
                    <span className={cn("status", status.tone === "danger" && "danger-text")}>
                        <span className={cn("dot", status.tone)} aria-hidden="true" />
                        {status.text}
                    </span>
                }
            >
                <SheetTitle className="mono cp-drawer-name">{server.name}</SheetTitle>
                <SheetDescription>{serverRolesLabel(server.roles)}</SheetDescription>
            </SheetHeader>
            <SheetBody className="cp-drawer">
                {note && (
                    <div className={cn("cp-notice", note.tone)}>
                        {note.tone === "danger" ? (
                            <IconAlertCircle aria-hidden="true" />
                        ) : (
                            <IconAlertTriangle aria-hidden="true" />
                        )}
                        <div className="grow">
                            <div className={note.next ? "what" : undefined}>{note.what}</div>
                            {note.next && <div className="next">{note.next}</div>}
                        </div>
                    </div>
                )}
                <div className="cp-s-actions">
                    {terminal && <OpenTerminalButton computeId={computeId} servers={[terminal]} />}
                    <Button variant="outline" size="sm" asChild>
                        <Link href="/monitoring">
                            <ProductIcon.monitoring aria-hidden="true" />
                            Open in Monitoring
                        </Link>
                    </Button>
                </div>
                <div className="cp-drawer-sec">
                    <h3>
                        Usage <span className="muted">now</span>
                    </h3>
                    {server.resources ? (
                        <div className="cp-usage">
                            {MEASURES.map((measure) => (
                                <div key={measure} className="cp-usage-row">
                                    <MeterRow measure={measure} view={view} levels={levels} />
                                    <span className="cp-amount">{amountOf(server, measure) ?? ""}</span>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <div className="cp-s-none">No usage reported right now</div>
                    )}
                </div>
                <ServerRoleField computeId={computeId} server={server} />
                <dl className="facts">
                    {serverFacts(server, view).map(([label, value]) => (
                        <Fragment key={label}>
                            <dt>{label}</dt>
                            <dd>{value}</dd>
                        </Fragment>
                    ))}
                </dl>
                <div className="cp-danger-row">
                    {server.forgettable && !server.connected ? (
                        <>
                            <span className="grow">Gone for good? Forget it without waiting for it to answer.</span>
                            <Button variant="destructive" size="sm" onClick={() => void forget()}>
                                Forget Server
                            </Button>
                        </>
                    ) : (
                        <>
                            <span className="grow">Moves its Apps to other Servers, then uninstalls Fastploy.</span>
                            <RemoveServerDialog computeId={computeId} serverName={server.name}>
                                <Button variant="destructive" size="sm">
                                    Remove Server
                                </Button>
                            </RemoveServerDialog>
                        </>
                    )}
                </div>
            </SheetBody>
        </>
    );
}
