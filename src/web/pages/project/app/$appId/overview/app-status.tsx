import { IconChevronRight, IconCirclePlusFilled, IconLockFilled, IconX } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppPageView } from "@/shared/contracts/app/apps";
import { formatCores, formatMegabytes } from "@/shared/format/number";
import { appDomainStatusZodModel } from "@/shared/model/app-domain.model";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { type ReplicaPlacement, replicaLabel } from "@/shared/model/replica-info.model";
import { latestDeploymentObject } from "@/shared/status/registry";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { referenceName, referenceVariable } from "@/shared/utils/reference-variable.utils";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import { CopyButton } from "@/web/components/custom/copy-button";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { ServerName } from "@/web/components/custom/server-name";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Link } from "@/web/components/ui/link";
import { Loader } from "@/web/components/ui/loader";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDeployApp } from "@/web/lib/hooks/use-deploy-app";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import {
    confirmingNote,
    notReadyNote,
    partlyReady,
    replicaSummary,
    statusSince,
} from "@/web/lib/utils/app-replicas.utils";
import { isServing, liveAppState } from "@/web/lib/utils/app-state.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { Spark } from "@/web/pages/monitoring/spark";
import { NodeMark } from "@/web/pages/project/$projectId/node-mark";
import { useReplicaCpu } from "./use-replica-cpu";

const CHECKING = <span className="text-muted-foreground">Checking…</span>;

type Connection = AppPageView["connectsTo"][number];
type ProjectApp = AppPageView["projectApps"][number];

/**
 * What is true about the App right now: its Replicas on their Servers, then one fact a row: its domains, its private
 * domain, its last Deployment, the Apps its variables connect it to and what each Replica reserves. `usage` sits
 * between the two, as the design draws the panel's Overview. A database has one Replica and its header names its
 * private domain, so it shows only why its Replica is not ready, then its usage.
 */
export default function AppStatusSummary({
    app,
    everDeployed,
    connectsTo,
    projectApps = [],
    readonly = true,
    serviceName,
    usage,
}: {
    app: AppExtendedModel;
    everDeployed: boolean;
    connectsTo: Connection[];
    /** The Project's Apps, whose databases of this Environment the App can connect to. */
    projectApps?: ProjectApp[];
    readonly?: boolean;
    /** The service name a fastploy.yaml gives the App, which is its private domain. */
    serviceName?: string;
    usage?: ReactNode;
}) {
    const live = useAppStatus((state) => state.appStatus.get(app.id));
    if (app.appType !== "APP")
        return (
            <>
                <LastDeployFailed live={live} />
                <ReplicaNotes live={live} />
                {usage}
            </>
        );
    const databases = projectApps.filter(
        (candidate) =>
            candidate.appType !== "APP" &&
            candidate.environmentId === app.environmentId &&
            !connectsTo.some(({ appId }) => appId === candidate.id),
    );
    return (
        <>
            <LastDeployFailed live={live} />
            <section className="sp-section" aria-labelledby="app-replicas-title">
                <div className="sp-heading">
                    <h3 id="app-replicas-title">
                        <ReplicaCount live={live} everDeployed={everDeployed} />
                    </h3>
                    <ServerSpread replicas={live?.replicas ? live.placement : undefined} />
                    <HelpHint label="About Replicas">
                        {app.appVolumes.length > 0
                            ? "It runs where its Volume is. If that Server is lost, it waits for it or comes back from a Backup."
                            : "If a Server is lost, its Replicas start again on the others."}
                    </HelpHint>
                </div>
                <ReplicaNotes live={live} />
                {!!live?.replicas && <ReplicaPlacementList appId={app.id} replicas={live.placement} />}
            </section>
            {usage}
            <section className="sp-section" aria-labelledby="app-facts-title">
                <div className="sp-heading">
                    <h3 id="app-facts-title">Networking</h3>
                    {!readonly && (
                        <span className="actions">
                            <ConnectDatabase app={app} databases={databases} />
                        </span>
                    )}
                </div>
                <dl className="facts">
                    <StatusRow label="Domains">
                        <DomainsValue domains={app.domains} />
                    </StatusRow>
                    <StatusRow label="Private domain">
                        <PrivateDomainValue
                            app={app}
                            domain={serviceName ?? ResourceNameUtils.toPrivateDomain(app.id)}
                        />
                    </StatusRow>
                    <StatusRow label="Last Deployment">
                        <LastDeployment live={live} everDeployed={everDeployed} />
                    </StatusRow>
                    <StatusRow label="Connects to">
                        <Connections app={app} connections={connectsTo} projectApps={projectApps} />
                    </StatusRow>
                    <StatusRow label="Scale">
                        <ScaleValue app={app} />
                    </StatusRow>
                </dl>
            </section>
        </>
    );
}

function StatusRow({ label, children }: { label: string; children: ReactNode }) {
    return (
        <>
            <dt>{label}</dt>
            <dd>{children}</dd>
        </>
    );
}

/** The name the Environment's other Apps reach it at, to copy; the copy button's hint names the reference variable. */
function PrivateDomainValue({ app, domain }: { app: AppExtendedModel; domain: string }) {
    // One line on a phone too: the name truncates before its copy button wraps under it.
    return (
        <span className="flex min-w-0 max-w-full flex-nowrap items-center gap-1">
            <span className="truncate font-mono">{domain}</span>
            <CopyButton
                value={domain}
                label="private domain"
                className="size-6"
                hint={`Apps in this Environment reach it here, or with ${referenceVariable(referenceName(app), "HOST")}`}
            />
        </span>
    );
}

/** What each Replica reserves, else the most it may use, as Settings → Scale sets them. */
function ScaleValue({ app }: { app: AppExtendedModel }) {
    const reserved = app.cpuReservation !== null || app.memoryReservation !== null;
    const cpu = app.cpuReservation ?? app.cpuLimit;
    const memory = app.memoryReservation ?? app.memoryLimit;
    const parts = [cpu ? formatCores(cpu / 1000) : undefined, memory ? formatMegabytes(memory) : undefined].filter(
        Boolean,
    );
    if (parts.length === 0) return <span className="text-muted-foreground">Shares its Servers</span>;
    return (
        <>
            <span className="tabular-nums">{parts.join(" · ")} per Replica</span>
            <HelpHint label="About scale">
                {reserved ? "Reserved for each Replica." : "The most each Replica may use."} Change them in Settings →
                Scale.
            </HelpHint>
        </>
    );
}

/** The latest Deployment in the App's Deployments tab, its log open. */
const latestDeploymentHref = ({ projectId, environmentId, appId, deploymentId }: AppLiveStatusModel) =>
    appPath({ projectId, environmentId, appId, tab: "deployments", logs: deploymentId });

/**
 * A failed deploy while the App still serves the one before it: what failed in one line, and the way to its log.
 * A failed App with nothing serving says so in the panel's header already.
 */
function LastDeployFailed({ live }: { live?: AppLiveStatusModel }) {
    if (!live || !liveAppState(live.deploymentStatus, isServing(live)).lastDeployFailed) return null;
    const reason = live.errorMessage?.split("\n")[0];
    return (
        <div className="list-group attn" role="status">
            <div className="attn-row">
                <IconX className="danger-text" aria-hidden="true" />
                <div className="min-w-0">
                    <div className="what truncate">Last deploy failed</div>
                    <div className="next truncate">
                        {reason ? `${reason} · ` : ""}Still serving the previous Deployment
                    </div>
                </div>
                <Button asChild size="sm" variant="outline" className="end">
                    <Link href={latestDeploymentHref(live)} resetScroll={false}>
                        View Deployment
                    </Link>
                </Button>
            </div>
        </div>
    );
}

/** "spread over 3 Servers" beside the count, once the Replicas are placed. */
function ServerSpread({ replicas }: { replicas?: ReplicaPlacement[] }) {
    if (!replicas?.length) return null;
    const servers = new Set(replicas.map(({ serverName }) => serverName)).size;
    return (
        <span className="muted">
            spread over {servers} {servers === 1 ? "Server" : "Servers"}
        </span>
    );
}

/** Chips a row of the facts shows before one more chip counts the rest. */
const CONNECTION_CHIPS = 3;

/** "postgres, by DATABASE_URL"; a Compose service's `depends_on` names no variable. */
function connectionLabel({ name, variables }: Connection) {
    return variables.length > 0 ? `${name}, by ${variables.join(", ")}` : name;
}

/** The mark of another App of the Project: a database's or template's logo, else the App glyph. */
/** The mark of the App a connection reaches. */
export function ConnectionMark({ connection, projectApps }: { connection: Connection; projectApps: ProjectApp[] }) {
    const other = projectApps.find(({ id }) => id === connection.appId);
    return <NodeMark app={{ appType: other?.appType ?? "APP", iconSource: other?.iconSource ?? null }} />;
}

/** "+2", whose hint names the rest. */
function MoreChip({ names }: { names: string[] }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button type="button" className="chip chip-more">
                    +{names.length}
                </button>
            </TooltipTrigger>
            <TooltipContent>{names.join(", ")}</TooltipContent>
        </Tooltip>
    );
}

/** Each App the canvas draws a line to as a chip with its mark that opens it; its hint names the variables. */
function Connections({
    app,
    connections,
    projectApps,
}: {
    app: AppExtendedModel;
    connections: Connection[];
    projectApps: ProjectApp[];
}) {
    if (connections.length === 0) return <span className="text-muted-foreground">No other App yet</span>;
    const shown = connections.length > CONNECTION_CHIPS ? connections.slice(0, CONNECTION_CHIPS) : connections;
    const rest = connections.slice(shown.length);
    return (
        <span className="chip-row">
            {shown.map((connection) => (
                <Tooltip key={connection.appId}>
                    <TooltipTrigger asChild>
                        <Link
                            href={appPath({
                                projectId: app.projectId,
                                environmentId: app.environmentId,
                                appId: connection.appId,
                            })}
                            className="chip hover:text-foreground"
                            aria-label={connectionLabel(connection)}
                        >
                            <ConnectionMark connection={connection} projectApps={projectApps} />
                            <span className="truncate">{connection.name}</span>
                        </Link>
                    </TooltipTrigger>
                    <TooltipContent>{connectionLabel(connection)}</TooltipContent>
                </Tooltip>
            ))}
            {rest.length > 0 && <MoreChip names={rest.map(connectionLabel)} />}
        </span>
    );
}

/**
 * The Apps whose variables reach a database, a row each with its mark, name and the variables, opening it: what
 * breaks when the database changes.
 */
export function UsedBy({
    app,
    usedBy,
    projectApps = [],
}: {
    app: AppExtendedModel;
    usedBy: Connection[];
    projectApps?: ProjectApp[];
}) {
    return (
        <section className="sp-section" aria-labelledby="app-used-by-title">
            <div className="sp-heading">
                <h3 id="app-used-by-title">Used by</h3>
            </div>
            {usedBy.length === 0 ? (
                <p className="text-copy-13 text-muted-foreground">No App connects to it yet.</p>
            ) : (
                <ul className="list-group">
                    {usedBy.map((connection) => (
                        <li key={connection.appId}>
                            <Link
                                href={appPath({
                                    projectId: app.projectId,
                                    environmentId: app.environmentId,
                                    appId: connection.appId,
                                })}
                                className="row"
                            >
                                <span className="mark sm">
                                    <ConnectionMark connection={connection} projectApps={projectApps} />
                                </span>
                                <span className="stack-2 flex-1">
                                    <span className="truncate">{connection.name}</span>
                                    {connection.variables.length > 0 && (
                                        <span className="truncate font-mono">{connection.variables.join(", ")}</span>
                                    )}
                                </span>
                                <IconChevronRight
                                    className="size-4 shrink-0 text-muted-foreground"
                                    aria-hidden="true"
                                />
                            </Link>
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}

/** The count, or while a rollout brings its Replicas up, "Deploying · 2 of 3 Replicas". */
function ReplicaCount({ live, everDeployed }: { live?: AppLiveStatusModel; everDeployed: boolean }) {
    const summary = replicaSummary(live, everDeployed);
    if (!summary) return CHECKING;
    if (live?.deploymentStatus === "DEPLOYING" && live.replicas && (live.readyReplicas ?? 0) < live.replicas)
        return (
            <span className="warn-text tabular-nums">
                Deploying · {live.readyReplicas ?? 0} of {live.replicas} Replicas
            </span>
        );
    return <span className={cn("tabular-nums", notReadyNote(live) && "warn-text")}>{summary}</span>;
}

/** Why fewer Replicas are ready than it asks for, or that a rollout checks they stay up, under the count. */
function ReplicaNotes({ live }: { live?: AppLiveStatusModel }) {
    const note = notReadyNote(live);
    const confirming = confirmingNote(live);
    if (!note && !confirming) return null;
    return (
        <div className="mb-2 space-y-1 text-copy-13 text-muted-foreground">
            {note && <p>{note}</p>}
            {confirming && <p>{confirming}</p>}
            {partlyReady(live) && live?.notReadyReason && (
                <details>
                    <summary className="w-fit cursor-pointer text-tertiary hover:text-foreground">
                        Technical details
                    </summary>
                    <p className="whitespace-pre-wrap wrap-anywhere pt-1 font-mono">{live.notReadyReason}</p>
                </details>
            )}
        </div>
    );
}

/**
 * What one Replica does for the App now: "Ready" while it serves, "Starting" or "Backoff" on its way there, or what its
 * Server's state says instead. The list holds no Replica on its way out, which the count does not count either.
 */
function replicaState(replica: ReplicaPlacement) {
    if (replica.serverReach !== "CONNECTED") return replicaLabel(replica);
    if (replica.ready) return "Ready";
    return replica.phase === "RUNNING" ? "Not ready" : replicaLabel(replica);
}

/** A card's dot: green while it serves, the loader on its way, red when its Server is gone. */
function ReplicaMark({ replica }: { replica: ReplicaPlacement }) {
    if (replica.serverReach !== "CONNECTED") return <span className="dot danger" aria-hidden="true" />;
    if (replica.ready) return <span className="dot ok" aria-hidden="true" />;
    return replica.phase === "RUNNING" ? <span className="dot warn" aria-hidden="true" /> : <Loader size="sm" />;
}

/** Cards a row holds before the last one counts the rest. */
const REPLICA_CARDS = 6;

/**
 * Each Replica as a card with the Server it runs on, its CPU now and a line of its CPU since the panel opened, from
 * the same live status as the count above. A Replica on its way says its state instead, in the warn colour.
 */
function ReplicaPlacementList({ appId, replicas }: { appId: string; replicas?: ReplicaPlacement[] }) {
    const cpu = useReplicaCpu(appId, Boolean(replicas?.length));
    if (!replicas?.length) return null;
    const shown = replicas.length > REPLICA_CARDS ? replicas.slice(0, REPLICA_CARDS - 1) : replicas;
    const rest = replicas.slice(shown.length);
    return (
        <ul aria-label="Replica placement" className="replicas">
            {shown.map((replica) => {
                const state = replicaState(replica);
                const readings = cpu.get(replica.replicaId) ?? [];
                const serving = state === "Ready";
                const now = readings.at(-1);
                return (
                    <li key={replica.replicaId} className="replica">
                        <span className="top">
                            <ReplicaMark replica={replica} />
                            <ServerName name={replica.serverName} className="where" />
                            <span
                                className={cn(
                                    "end tabular-nums",
                                    !serving && (replica.serverReach === "CONNECTED" ? "warn-text" : "danger-text"),
                                )}
                            >
                                {serving && now !== undefined ? formatCores(now) : state}
                            </span>
                        </span>
                        <Spark
                            values={serving ? readings : []}
                            max={Math.max(0, ...readings) * 1.15}
                            tone={serving ? undefined : "warn"}
                            area
                            label={`CPU of the Replica on ${replica.serverName}, since the panel opened`}
                        />
                    </li>
                );
            })}
            {rest.length > 0 && (
                <li className="replica replica-more" title={rest.map(({ serverName }) => serverName).join(", ")}>
                    <b>+{rest.length}</b>
                    <span>
                        more on {new Set(rest.map(({ serverName }) => serverName)).size}{" "}
                        {new Set(rest.map(({ serverName }) => serverName)).size === 1 ? "Server" : "Servers"}
                    </span>
                </li>
            )}
        </ul>
    );
}

type AppDomain = AppExtendedModel["domains"][number];

const domainAddress = (appDomain: AppDomain) =>
    `${appDomain.hostname}${appDomain.pathPrefix === "/" ? "" : appDomain.pathPrefix}`;

/**
 * The first domain, a link once it is live, with one chip counting the rest; then TLS while it serves over HTTPS, or
 * what it still waits for.
 */
function DomainsValue({ domains }: { domains: AppDomain[] }) {
    const [first, ...rest] = domains;
    if (!first) return <span className="text-muted-foreground">None</span>;
    const status = appDomainStatusZodModel.catch("ERROR").parse(first.status);
    return (
        <>
            <span className="chip-row">
                {status === "ACTIVE" ? (
                    <a
                        href={`https://${first.hostname}${first.pathPrefix}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="truncate font-mono hover:underline"
                    >
                        {domainAddress(first)}
                    </a>
                ) : (
                    <span className="truncate font-mono">{domainAddress(first)}</span>
                )}
                {rest.length > 0 && <MoreChip names={rest.map(domainAddress)} />}
            </span>
            {status === "ACTIVE" ? (
                <span className="chip chip-plain">
                    <IconLockFilled aria-hidden="true" />
                    TLS
                </span>
            ) : (
                <StatusBadge object="appDomain" status={status} size="sm" />
            )}
        </>
    );
}

/**
 * The latest Deployment's word and age; it opens that Deployment's log in the Deployments tab. A stopped App says Stopped, not Replaced, since
 * it was stopped.
 */
function LastDeployment({ live, everDeployed }: { live?: AppLiveStatusModel; everDeployed: boolean }) {
    if (!live) return everDeployed ? CHECKING : <span className="text-muted-foreground">None yet</span>;
    if (!live.hasDeployment) return <span className="text-muted-foreground">None yet</span>;
    const since = statusSince(live);
    return (
        <Link
            href={latestDeploymentHref(live)}
            resetScroll={false}
            className="inline-flex items-center gap-2 rounded-sm outline-none hover:underline focus-visible:focus-ring"
        >
            <StatusBadge
                object={latestDeploymentObject(live.deploymentStatus)}
                status={live.deploymentStatus}
                size="sm"
            />
            {since && <RelativeTime at={since} className="text-muted-foreground" />}
        </Link>
    );
}

/** Connecting to a database in one action: the database's reference variable is written, and the toast offers to deploy it. */
function ConnectDatabase({ app, databases }: { app: AppExtendedModel; databases: ProjectApp[] }) {
    const connect = useApiMutation(appContracts.connectAppToDatabase, { problems: "caller" });
    const deployApp = useDeployApp();
    if (databases.length === 0) return null;
    const deploy = () =>
        void deployApp({
            id: app.id,
            name: app.name,
            projectId: app.projectId,
            projectName: app.project.name,
            environmentId: app.environmentId,
        });
    const choose = (database: ProjectApp) =>
        void Toast.fromMutation(
            () => connect.mutateAsync({ params: { appId: app.id }, body: { databaseAppId: database.id } }),
            ({ variable }) => `Connected to ${database.name} by ${variable}. Deploy to apply it.`,
            `Connecting to ${database.name}…`,
            { action: () => ({ label: "Deploy", onClick: deploy }) },
        );
    return (
        <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm">
                    <IconCirclePlusFilled /> Connect a database
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
                {databases.map((database) => (
                    <DropdownMenuItem key={database.id} onSelect={() => choose(database)}>
                        {database.name}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
