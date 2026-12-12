import { IconChevronDown as ChevronDown, IconServer2 as Server2 } from "@tabler/icons-react";
import type { ServerInstallState } from "@/shared/agent-protocol/v1/enroll";
import { computeContracts } from "@/shared/contracts/app/compute";
import type { ComputeNodeLifecycleModel, ComputeServerModel } from "@/shared/model/compute-management.model";
import { type ServerRole, serverRolesDescription, serverRolesLabel } from "@/shared/model/server-info.model";
import type { ServerResourceModel } from "@/shared/model/server-resource.model";
import { DISK_USAGE_THRESHOLDS, diskUsage } from "@/shared/utils/disk-usage.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { PageSection } from "@/web/components/custom/page-header";
import { UsageMeterItem } from "@/web/components/custom/resource-usage-charts";
import { ServerUsageMeters } from "@/web/components/custom/usage-meter";
import { Button } from "@/web/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/web/components/ui/collapsible";
import {
    Sheet,
    SheetBody,
    SheetContent,
    SheetDescription,
    SheetFooter,
    SheetHeader,
    SheetTitle,
    SheetTrigger,
} from "@/web/components/ui/sheet";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiMutation } from "@/web/lib/api/use-api";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { useConfirmDialog, useInputDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { RemoveServerDialog } from "../compute-dialogs";
import { CleanupCommand } from "../compute-removal-content";
import { installBadges } from "../server-install-steps";
import { ServerRolesSelect } from "../server-roles-select";
import { UnfinishedInstall } from "../unfinished-install";
import { useTerminalServers } from "./security-queries";
import { OpenTerminalButton } from "./terminal-sessions";

type TerminalServer = { id: string; name: string };

export default function ComputeServers({
    computeId,
    servers,
    lifecycleNodes,
}: {
    computeId: string;
    servers: ComputeServerModel[];
    lifecycleNodes: ComputeNodeLifecycleModel[];
}) {
    // The Servers a terminal can open on; none while the Server terminal is off.
    const terminalServers = useTerminalServers(computeId);
    const pendingLifecycleNodes = lifecycleNodes.filter(
        (node) => !servers.some((server) => server.name === node.name) && node.status !== "ACTIVE",
    );
    const lifecycleByName = new Map(lifecycleNodes.map((node) => [node.name, node]));
    const terminalByName = new Map(terminalServers.map((server) => [server.name, server]));
    const online = servers.filter((server) => server.connected).length;
    const paged = usePagedItems(servers);

    return (
        <PageSection title="Servers" fact={servers.length > 0 ? onlineFact(online, servers.length) : undefined}>
            {servers.length === 0 && pendingLifecycleNodes.length === 0 ? (
                <EmptyState size="sm" icon={Server2} title="No Servers yet" />
            ) : (
                <div>
                    <ul className="divide-y overflow-hidden rounded-lg border">
                        {paged.items.map((server) => (
                            <ServerLine
                                key={server.name}
                                computeId={computeId}
                                server={server}
                                lifecycle={lifecycleByName.get(server.name)}
                                terminal={terminalByName.get(server.name)}
                            />
                        ))}
                        {pendingLifecycleNodes.map((node) =>
                            node.install ? (
                                <ServerInstallCard
                                    key={node.name}
                                    computeId={computeId}
                                    name={node.name}
                                    install={node.install}
                                />
                            ) : (
                                <ServerCleanupCard key={node.name} computeId={computeId} node={node} />
                            ),
                        )}
                    </ul>
                    {paged.pager}
                </div>
            )}
        </PageSection>
    );
}

/** "4 online", or "3 of 4 online" with one down. */
function onlineFact(online: number, total: number) {
    return online === total ? `${total} online` : `${online} of ${total} online`;
}

/** A Server whose install has not finished: it is in the Compute, but runs nothing yet. */
function ServerInstallCard({
    computeId,
    name,
    install,
}: {
    computeId: string;
    name: string;
    install: ServerInstallState;
}) {
    const { label, tone } = installBadges[install.state];
    return (
        <li className="space-y-3 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                    <span className="font-mono text-copy-14">{name}</span>
                    <StatusBadge tone={tone} busy={install.state === "INSTALLING"}>
                        {label}
                    </StatusBadge>
                </div>
                <RemoveServerDialog computeId={computeId} serverName={name}>
                    <Button variant="outline" size="sm">
                        Remove Server
                    </Button>
                </RemoveServerDialog>
            </div>
            <UnfinishedInstall install={install} />
        </li>
    );
}

/** Asks for the Server's name, then removes it from the Compute without waiting for it to answer. */
function useForgetServer(computeId: string, name: string, description: string) {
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

function ServerCleanupCard({ computeId, node }: { computeId: string; node: ComputeNodeLifecycleModel }) {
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
        <li className="space-y-3 bg-warning/5 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <div className="flex items-center gap-2">
                        <span className="font-mono text-copy-14">{node.name}</span>
                        <StatusBadge tone={failed ? "destructive" : "warning"} busy={!failed}>
                            {cleanupLabel(node)}
                        </StatusBadge>
                    </div>
                    {draining && node.waitingFor && (
                        <p className="mt-1 text-xs text-muted-foreground">{node.waitingFor}</p>
                    )}
                    {node.lastError && <p className="mt-1 text-xs text-destructive">{node.lastError}</p>}
                </div>
                <div className="flex gap-2">
                    {draining && (
                        <Button
                            variant="outline"
                            size="sm"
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
                            size="sm"
                            onClick={() =>
                                void Toast.fromMutation(() => retryCleanup.mutateAsync(onServer), "Cleanup restarted")
                            }
                        >
                            Retry
                        </Button>
                    )}
                    {failed && !node.phase && (
                        <RemoveServerDialog computeId={computeId} serverName={node.name}>
                            <Button variant="outline" size="sm">
                                Remove again
                            </Button>
                        </RemoveServerDialog>
                    )}
                    {!draining && (
                        <Button variant="destructive" size="sm" onClick={() => void forget()}>
                            Forget
                        </Button>
                    )}
                </div>
            </div>
            {failed && <CleanupCommand />}
        </li>
    );
}

/** Where a removal is: moving the Server's Apps off, removing its software, finalizing, or failed. */
function cleanupLabel(node: ComputeNodeLifecycleModel) {
    if (node.status === "ERROR") return "Cleanup failed";
    if (node.phase === "DRAIN") return "Moving Apps";
    return node.phase === "FINALIZE" ? "Finalizing" : "Removing";
}

/** A Server's use as percentages, or nothing while it cannot be read. */
function usagePercents(resources?: ServerResourceModel) {
    if (!resources) return {};
    const share = (used: number, capacity: number) => (capacity > 0 ? (used / capacity) * 100 : undefined);
    const disk = diskUsage(resources);
    return {
        cpuPercent: share(resources.cpuUsage, resources.cpuCapacity),
        ramPercent: share(resources.ramUsage, resources.ramCapacity),
        diskPercent: disk.capacity > 0 ? disk.usedPercent : undefined,
    };
}

/**
 * One Server: whether it is up, its size and address, its role, and its CPU, memory and disk; then its terminal,
 * details and usage charts, and why a removal stopped.
 */
function ServerLine({
    computeId,
    server,
    lifecycle,
    terminal,
}: {
    computeId: string;
    server: ComputeServerModel;
    lifecycle?: ComputeNodeLifecycleModel;
    terminal?: TerminalServer;
}) {
    return (
        <li>
            <Collapsible>
                <div className="grid gap-3 px-4 py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_14rem] md:items-center md:gap-6">
                    <ServerIdentity server={server} />
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <ServerRoleSelect computeId={computeId} server={server} />
                        {terminal && <OpenTerminalButton computeId={computeId} server={terminal} />}
                        <ServerDetails computeId={computeId} server={server} />
                        <CollapsibleTrigger asChild>
                            <Button variant="ghost" size="sm" className="group">
                                Usage
                                <ChevronDown className="size-4 transition-transform duration-fast group-data-[state=open]:rotate-180" />
                            </Button>
                        </CollapsibleTrigger>
                    </div>
                    <ServerUsageMeters usage={usagePercents(server.resources)} diskThresholds={DISK_USAGE_THRESHOLDS} />
                </div>
                <RemovalNotice computeId={computeId} nodeName={server.name} lifecycle={lifecycle} />
                {server.forgettable && !server.connected && <GoneNotice computeId={computeId} server={server} />}
                <CollapsibleContent className="border-t">
                    <ServerMetricCharts resources={server.resources} />
                </CollapsibleContent>
            </Collapsible>
        </li>
    );
}

/** "4 CPU · 8 GB", from what the Server reports, or nothing before its first report. */
function serverSize({ cpuMillis, memoryBytes }: Pick<ComputeServerModel, "cpuMillis" | "memoryBytes">) {
    if (cpuMillis === null || memoryBytes === null) return undefined;
    return `${cpuMillis / 1000} CPU · ${SizeConverter.convertBytesToReadableSize(memoryBytes)}`;
}

/** "Lost" once the failure detector moved its Apps away, else "Offline" while it is not connected. */
const downLabel = ({ lost }: Pick<ComputeServerModel, "lost">) => (lost ? "Lost" : "Offline");

function ServerIdentity({ server }: { server: ComputeServerModel }) {
    const up = server.connected;
    const health = healthLabel(server);
    const facts = [serverSize(server)].filter(Boolean);
    return (
        <div className="min-w-0 space-y-1">
            <p className="flex min-w-0 items-center gap-2">
                <span
                    className={cn("size-2 shrink-0 rounded-full", up ? "bg-success" : "bg-danger")}
                    aria-hidden="true"
                />
                <span className="truncate font-mono text-label-14 text-foreground" title={server.name}>
                    {server.name}
                </span>
                <span className={up ? "sr-only" : "text-copy-13 text-danger"}>{up ? "Online" : downLabel(server)}</span>
            </p>
            <p className="truncate text-copy-13 text-muted-foreground">
                {facts.join(" · ")}
                {facts.length > 0 && server.ip && " · "}
                {server.ip && <span className="font-mono text-label-12">{server.ip}</span>}
            </p>
            {health !== "OK" && <p className="text-copy-13 text-warning">{health}</p>}
        </div>
    );
}

/**
 * Why the last removal of a Server that is still here stopped: a drain that could not finish leaves the
 * Server serving and taking Apps, with the reason kept until it is dismissed.
 */
function RemovalNotice({
    computeId,
    nodeName,
    lifecycle,
}: {
    computeId: string;
    nodeName: string;
    lifecycle?: ComputeNodeLifecycleModel;
}) {
    const keepServer = useApiMutation(computeContracts.keepServer);
    if (!lifecycle?.lastError) return null;
    return (
        <div className="flex flex-col gap-2 px-4 pb-3 md:flex-row md:items-center md:justify-between">
            <p className="text-xs text-muted-foreground">Removal stopped: {lifecycle.lastError}</p>
            <Button
                variant="ghost"
                size="sm"
                onClick={() => keepServer.mutate({ params: { computeId }, body: { server: nodeName } })}
            >
                Dismiss
            </Button>
        </div>
    );
}

/**
 * A Server Fastploy lost or has not heard from for 5 minutes. Removing it would wait for it to answer, so one gone for
 * good is forgotten instead, even the Compute's last.
 */
function GoneNotice({ computeId, server }: { computeId: string; server: ComputeServerModel }) {
    const forget = useForgetServer(
        computeId,
        server.name,
        `Removes ${server.name} from this Compute without waiting for it to answer. If the Server comes back, run the cleanup command on it.`,
    );
    return (
        <div className="flex flex-col gap-2 px-4 pb-3 md:flex-row md:items-center md:justify-between">
            <p className="text-xs text-muted-foreground">
                Fastploy can't reach {server.name}. If it is gone for good, forget it.
            </p>
            <Button variant="destructive" size="sm" onClick={() => void forget()}>
                Forget Server
            </Button>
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

function ServerRoleSelect({ computeId, server }: { computeId: string; server: ComputeServerModel }) {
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
        <div className="flex items-center gap-2">
            <label htmlFor={id} className="text-copy-13 text-muted-foreground">
                Roles
            </label>
            <ServerRolesSelect id={id} value={server.roles} onChange={(roles) => void change(roles)} className="w-45" />
        </div>
    );
}

function ServerMetricCharts({ resources }: { resources?: ServerResourceModel }) {
    if (!resources) return <p className="p-4 text-copy-13 text-muted-foreground">Can't load usage right now</p>;

    const disk = diskUsage(resources);

    return (
        <div className="space-y-3 p-4">
            <div className="grid gap-6 md:grid-cols-3">
                <UsageMeterItem
                    meter={{
                        label: "CPU",
                        used: resources.cpuUsage,
                        capacity: resources.cpuCapacity,
                        format: (value) => `${Number(value.toFixed(2))} cores`,
                    }}
                />
                <UsageMeterItem
                    meter={{
                        label: "Memory",
                        used: resources.ramUsage,
                        capacity: resources.ramCapacity,
                        format: (value) => SizeConverter.convertBytesToReadableSize(value, 1),
                    }}
                />
                <UsageMeterItem
                    meter={{
                        label: "Storage",
                        used: disk.used,
                        capacity: disk.capacity,
                        thresholds: DISK_USAGE_THRESHOLDS,
                        format: (value) => SizeConverter.convertBytesToReadableSize(value, 1),
                    }}
                />
            </div>
        </div>
    );
}

/**
 * OK, or what is wrong. Containers start only while the firewall works, so when neither does, the firewall is named as
 * the cause. Until install step 8 sets up containerd, its containers cannot answer yet.
 */
function healthLabel(
    server: Pick<
        ComputeServerModel,
        "memoryOk" | "diskOk" | "pidOk" | "runtimeHealthy" | "firewallOk" | "containerdVersion"
    >,
) {
    const runtimeDown = Boolean(server.containerdVersion) && server.runtimeHealthy === false;
    const problems = [
        !server.firewallOk && (runtimeDown ? "Firewall not working (its Apps are down)" : "Firewall not working"),
        !server.memoryOk && "Low memory",
        !server.diskOk && "Low disk",
        !server.pidOk && "Too many processes",
        server.firewallOk && runtimeDown && "Containers not answering",
    ].filter(Boolean);
    return problems.length ? problems.join(", ") : "OK";
}

/** Where its containers stand: the version of containerd that runs them, or that they are not set up yet. */
function containersLabel({ containerdVersion }: Pick<ComputeServerModel, "containerdVersion">) {
    return containerdVersion ? `containerd ${containerdVersion}` : "Not set up yet";
}

function statusLabel(server: Pick<ComputeServerModel, "connected" | "lost">) {
    if (server.lost) return "Lost: its Apps run on other Servers until it is back";
    return server.connected ? "Connected" : "Offline";
}

function getServerDetails(server: ComputeServerModel) {
    const unknown = "Not reported yet";
    return [
        { label: "Status", value: statusLabel(server) },
        { label: "Health", value: healthLabel(server) },
        { label: "IP", value: server.ip ?? unknown },
        { label: "Operating system", value: server.os ?? unknown },
        { label: "Architecture", value: server.architecture ?? unknown },
        { label: "CPU", value: server.cpuMillis === null ? unknown : `${server.cpuMillis / 1000} cores` },
        {
            label: "Memory",
            value: server.memoryBytes === null ? unknown : SizeConverter.convertBytesToReadableSize(server.memoryBytes),
        },
        { label: "Kernel", value: server.kernelVersion ?? unknown },
        { label: "Containers", value: containersLabel(server) },
    ];
}

function ServerDetails({ computeId, server }: { computeId: string; server: ComputeServerModel }) {
    return (
        <Sheet>
            <SheetTrigger asChild>
                <Button variant="outline" size="sm">
                    Details
                </Button>
            </SheetTrigger>
            <SheetContent size="lg">
                <SheetHeader>
                    <SheetTitle>{server.name}</SheetTitle>
                    <SheetDescription>{serverRolesLabel(server.roles)}</SheetDescription>
                </SheetHeader>
                <SheetBody>
                    <dl className="grid gap-x-6 gap-y-4 md:grid-cols-2">
                        {getServerDetails(server).map(({ label, value }) => (
                            <div key={label} className="min-w-0 space-y-1">
                                <dt className="text-label-12 text-muted-foreground">{label}</dt>
                                <dd className="break-words font-mono text-copy-13">{value}</dd>
                            </div>
                        ))}
                    </dl>
                </SheetBody>
                <SheetFooter className="md:justify-start">
                    <RemoveServerDialog computeId={computeId} serverName={server.name}>
                        <Button variant="destructive">Remove Server</Button>
                    </RemoveServerDialog>
                </SheetFooter>
            </SheetContent>
        </Sheet>
    );
}
