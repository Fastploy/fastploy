import {
    IconAlertCircleFilled,
    IconAlertTriangleFilled,
    IconChevronDown,
    IconChevronRight,
    IconInfoCircleFilled,
} from "@tabler/icons-react";
import { Fragment, type ReactNode, useEffect, useState } from "react";
import type { ServerInstallState } from "@/shared/agent-protocol/v1/enroll";
import { computeContracts } from "@/shared/contracts/app/compute";
import type { ComputeNodeLifecycleModel, ComputeServerModel } from "@/shared/model/compute-management.model";
import { type ServerRole, serverRolesDescription, serverRolesLabel } from "@/shared/model/server-info.model";
import { CopyButton } from "@/web/components/custom/copy-button";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Link } from "@/web/components/ui/link";
import { Progress } from "@/web/components/ui/progress";
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/web/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog, useInputDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { monitoringHref } from "@/web/pages/monitoring/use-monitoring-scope";
import { RemoveServerDialog } from "../compute-dialogs";
import { CleanupCommand } from "../compute-removal-content";
import {
    amountOf,
    downLine,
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
import { ServerUsage } from "./server-usage";
import { OpenTerminalButton } from "./terminal-sessions";

type TerminalServer = { id: string; name: string };

const MEASURES: Measure[] = ["cpu", "memory", "disk"];

const PHONE_COLUMNS = 3;

/**
 * The Compute's Servers as columns, each its state, size and roles over its CPU, memory and disk, and those still
 * installing or being removed before them: those carry what to do, so a phone's fold never hides them. A column opens
 * the Server's details, which `?server=` names.
 */
export default function ComputeServers({
    computeId,
    computeName,
    servers,
    lifecycleNodes,
    levels,
    openServer,
    onOpenServer,
}: {
    computeId: string;
    computeName: string;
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
    const folds = servers.length > Math.max(PHONE_COLUMNS - pending.length, 0) + 1;
    const othersUp = (name: string) => servers.some((other) => other.connected && other.name !== name);
    // A link to a Server that is gone, or one just forgotten, leaves nothing to open: the address stops naming it.
    const stale = openServer !== undefined && !open;
    useEffect(() => {
        if (stale) onOpenServer(undefined);
    }, [stale, onOpenServer]);

    return (
        <>
            <div className={cn("cp-res", count === 1 && "one", count > 6 && "many", folds && !shown && "folded")}>
                {pending.map((node) =>
                    node.install ? (
                        <InstallColumn key={node.name} computeId={computeId} name={node.name} install={node.install} />
                    ) : (
                        <CleanupColumn key={node.name} computeId={computeId} node={node} />
                    ),
                )}
                {servers.map((server) => (
                    <ServerColumn
                        key={server.name}
                        computeId={computeId}
                        server={server}
                        othersUp={othersUp(server.name)}
                        levels={levels}
                        removal={lifecycleByName.get(server.name)}
                        onOpen={() => onOpenServer(server.name)}
                    />
                ))}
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
                computeName={computeName}
                server={open}
                othersUp={open ? othersUp(open.name) : false}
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
    othersUp,
    levels,
    removal,
    onOpen,
}: {
    computeId: string;
    server: ComputeServerModel;
    othersUp: boolean;
    levels: UsageLevels;
    removal?: ComputeNodeLifecycleModel;
    onOpen: () => void;
}) {
    const view = serverView(server);
    const reporting = view.state === "online" && server.resources;
    return (
        <div className="cp-srv-col">
            <button
                type="button"
                className="cp-srv-col-head focus-visible:focus-ring-inset"
                onClick={onOpen}
                aria-label={`${server.name}, ${serverStatus(view, levels).text}: open its details`}
            >
                <ServerHead view={view} levels={levels} />
            </button>
            {removal?.lastError && <RemovalNote computeId={computeId} name={server.name} error={removal.lastError} />}
            <div className="cp-srv-body">
                {view.state !== "online" && (
                    <div className="cp-srv-gone">
                        <b>{view.state === "lost" ? "Lost" : "Offline"}</b>
                        {downLine(view.state, othersUp)}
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
        <div className="cp-srv-col cp-keep">
            <div className="cp-srv-col-head">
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
        <div className="cp-srv-col cp-keep is-removing">
            <div className="cp-srv-col-head">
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
                            <IconInfoCircleFilled aria-hidden="true" />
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

const STATUS_FACT: Record<ServerView["state"], { text: string; tone: string }> = {
    online: { text: "Connected", tone: "ok" },
    offline: { text: "Not connected", tone: "warn" },
    lost: { text: "Lost: its Apps run on other Servers until it is back", tone: "danger" },
};

/** A fact as the Agent reports it, such as a kernel version, in mono; one it has not reported, in words. */
const reported = (value: string | null | undefined) => (value ? <span className="cp-mono">{value}</span> : unknown);

/** The Server's facts, as its Agent reported them at its last hello and heartbeat. */
function serverFacts(server: ComputeServerModel, view: ServerView): [string, ReactNode][] {
    const status = STATUS_FACT[view.state];
    const health =
        view.state === "online" ? (
            <>
                {view.problems.join(", ") || "OK"}
                <HelpHint label="About health">
                    Health is what the Server reports about itself: its firewall works, its containers answer, and it is
                    not short of memory, disk or process IDs.
                </HelpHint>
            </>
        ) : (
            "Not reported right now"
        );
    return [
        [
            "Status",
            <span key="status" className="status">
                <span className={cn("dot", status.tone)} />
                {status.text}
            </span>,
        ],
        ["Health", health],
        [
            "IP address",
            server.ip ? (
                <Fragment key="ip">
                    <span className="cp-mono">{server.ip}</span>
                    <CopyButton value={server.ip} label="IP address" className="size-6" />
                </Fragment>
            ) : (
                unknown
            ),
        ],
        ["Size", view.size ?? unknown],
        ["Operating system", reported(server.os)],
        ["Architecture", reported(server.architecture)],
        ["Kernel", reported(server.kernelVersion)],
        ["Containers", server.containerdVersion ? `containerd ${server.containerdVersion}` : "Not set up yet"],
    ];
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
    othersUp: boolean,
    lifecycle?: ComputeNodeLifecycleModel,
): Advice | undefined {
    if (view.state === "lost")
        return {
            tone: "danger",
            what: `${server.name} is lost`,
            next: `${downLine("lost", othersUp)} If it is gone for good, forget it.`,
        };
    if (view.state === "offline")
        return {
            tone: "warn",
            what: `Fastploy can't reach ${server.name}`,
            next: othersUp
                ? "If it stays quiet, it counts as lost, and its Replicas start on the other Servers."
                : "If it stays quiet, it counts as lost. No other Server is up to take its Replicas.",
        };
    if (lifecycle?.lastError) return { tone: "danger", what: "Removal stopped", next: lifecycle.lastError };
    if (view.problems.length)
        return { tone: "warn", what: view.problems.join(", "), next: "Fastploy reports this from the Server's Agent." };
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
    computeName,
    server,
    othersUp,
    levels,
    lifecycle,
    terminal,
    onClose,
}: {
    computeId: string;
    computeName: string;
    server?: ComputeServerModel;
    othersUp: boolean;
    levels: UsageLevels;
    lifecycle?: ComputeNodeLifecycleModel;
    terminal?: TerminalServer;
    onClose: () => void;
}) {
    // The drawer slides out with the Server it showed, rather than going blank as it closes.
    const [shown, setShown] = useState(server);
    if (server && server !== shown) setShown(server);
    return (
        <Sheet open={server !== undefined} onOpenChange={(open) => !open && onClose()}>
            <SheetContent className="compute">
                {shown && (
                    <ServerDetails
                        computeId={computeId}
                        computeName={computeName}
                        server={shown}
                        othersUp={othersUp}
                        levels={levels}
                        lifecycle={lifecycle}
                        terminal={terminal}
                    />
                )}
            </SheetContent>
        </Sheet>
    );
}

/** A Server's details; the head names its Compute, which can share the Server's name, so the two read apart. */
function ServerDetails({
    computeId,
    computeName,
    server,
    othersUp,
    levels,
    lifecycle,
    terminal,
}: {
    computeId: string;
    computeName: string;
    server: ComputeServerModel;
    othersUp: boolean;
    levels: UsageLevels;
    lifecycle?: ComputeNodeLifecycleModel;
    terminal?: TerminalServer;
}) {
    const view = serverView(server);
    const status = serverStatus(view, levels);
    const note = advice(server, view, levels, othersUp, lifecycle);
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
                <SheetDescription>
                    Server on Compute {computeName} · {serverRolesLabel(server.roles)}
                </SheetDescription>
            </SheetHeader>
            <SheetBody className="cp-drawer">
                {note && (
                    <div className={cn("cp-notice", note.tone)}>
                        {note.tone === "danger" ? (
                            <IconAlertCircleFilled aria-hidden="true" />
                        ) : (
                            <IconAlertTriangleFilled aria-hidden="true" />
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
                        <Link href={monitoringHref({ computeId, serverName: server.name })}>
                            <ProductIcon.monitoring aria-hidden="true" />
                            Open in Monitoring
                        </Link>
                    </Button>
                </div>
                <div className="cp-drawer-sec">
                    <h3>
                        Usage <span className="muted">last 24 hours</span>
                    </h3>
                    <ServerUsage computeId={computeId} server={server} view={view} />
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
                            <span className="stack-2 grow">
                                <span>Forget Server</span>
                                <span>Gone for good? Forget it without waiting for it to answer.</span>
                            </span>
                            <Button variant="destructive" size="sm" onClick={() => void forget()}>
                                Forget Server
                            </Button>
                        </>
                    ) : (
                        <>
                            <span className="stack-2 grow">
                                <span>Remove Server</span>
                                <span>Moves its Apps to other Servers, then uninstalls Fastploy.</span>
                            </span>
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
