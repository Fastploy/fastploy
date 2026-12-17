import { IconArrowUpRight, IconCirclePlusFilled, IconX } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppPageView } from "@/shared/contracts/app/apps";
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
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDeployApp } from "@/web/lib/hooks/use-deploy-app";
import { useTabNavigation } from "@/web/lib/hooks/use-tab-navigation";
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

const CHECKING = <span className="text-muted-foreground">Checking…</span>;

type Connection = AppPageView["connectsTo"][number];
type ProjectApp = AppPageView["projectApps"][number];

/**
 * What is true about the App right now: its Replicas on their Servers, then one fact a row: its domains, its private
 * domain, its last Deployment and the Apps its variables connect it to. `usage` sits between the two, as the design
 * draws the panel's Overview.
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
                <h3 id="app-replicas-title">
                    <ReplicaCount live={live} everDeployed={everDeployed} />
                    <ServerSpread replicas={live?.replicas ? live.placement : undefined} />
                </h3>
                <ReplicaNotes live={live} />
                {!!live?.replicas && <ReplicaPlacementList replicas={live.placement} />}
            </section>
            {usage}
            <section className="sp-section" aria-labelledby="app-facts-title">
                <div className="sp-heading">
                    <h3 id="app-facts-title">{app.appType === "APP" ? "Networking" : "Connection"}</h3>
                    {!readonly && app.appType === "APP" && (
                        <span className="actions">
                            <ConnectDatabase app={app} databases={databases} />
                        </span>
                    )}
                </div>
                <dl className="facts">
                    {app.appType === "APP" && (
                        <StatusRow label="Domains">
                            <DomainLinks domains={app.domains} />
                        </StatusRow>
                    )}
                    <StatusRow label="Private domain">
                        <PrivateDomainValue
                            app={app}
                            domain={serviceName ?? ResourceNameUtils.toPrivateDomain(app.id)}
                        />
                    </StatusRow>
                    <StatusRow label="Last Deployment">
                        <LastDeployment live={live} everDeployed={everDeployed} />
                    </StatusRow>
                    {app.appType === "APP" && (
                        <StatusRow label="Connects to">
                            <Connections app={app} connections={connectsTo} />
                        </StatusRow>
                    )}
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

/** The name the Environment's other Apps reach it at, to copy, and the reference variable that reads it. */
function PrivateDomainValue({ app, domain }: { app: AppExtendedModel; domain: string }) {
    return (
        <>
            <span className="truncate font-mono">{domain}</span>
            <CopyButton value={domain} label="private domain" />
            <HelpHint>
                Apps in this Environment reach it here, or with the reference variable{" "}
                {referenceVariable(referenceName(app), "HOST")}.
            </HelpHint>
        </>
    );
}

/**
 * A failed deploy while the App still serves the one before it: what failed in one line, and the way to its log.
 * A failed App with nothing serving says so in the panel's header already.
 */
function LastDeployFailed({ live }: { live?: AppLiveStatusModel }) {
    const [, openTab] = useTabNavigation();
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
                <Button size="sm" variant="outline" className="end" onClick={() => openTab("deployments")}>
                    View Deployment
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

/** "postgres, by DATABASE_URL": each App the variables reach, linked, with the variables that reach it. */
function Connections({ app, connections }: { app: AppExtendedModel; connections: Connection[] }) {
    if (connections.length === 0) return <span className="text-muted-foreground">No other App yet</span>;
    return (
        <ul className="space-y-1">
            {connections.map((connection) => (
                <li key={connection.appId} className="min-w-0 truncate">
                    <Link
                        href={appPath({
                            projectId: app.projectId,
                            environmentId: app.environmentId,
                            appId: connection.appId,
                        })}
                        className="hover:underline"
                    >
                        {connection.name}
                    </Link>
                    <span className="text-muted-foreground">
                        {", by "}
                        <span className="font-mono">{connection.variables.join(", ")}</span>
                    </span>
                </li>
            ))}
        </ul>
    );
}

function ReplicaCount({ live, everDeployed }: { live?: AppLiveStatusModel; everDeployed: boolean }) {
    const summary = replicaSummary(live, everDeployed);
    if (!summary) return CHECKING;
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

/** Each Replica as a card with the Server it runs on and its state, from the same live status as the count above. */
function ReplicaPlacementList({ replicas }: { replicas?: ReplicaPlacement[] }) {
    if (!replicas?.length) return null;
    const shown = replicas.length > REPLICA_CARDS ? replicas.slice(0, REPLICA_CARDS - 1) : replicas;
    const rest = replicas.slice(shown.length);
    return (
        <ul aria-label="Replica placement" className="replicas">
            {shown.map((replica, index) => {
                const state = replicaState(replica);
                return (
                    <li key={replica.replicaId} className="replica">
                        <span className="top">
                            <ReplicaMark replica={replica} />
                            <b title={replica.serverName}>{replica.serverName}</b>
                            <span className={cn("end", state === "Ready" ? "ok-text" : "warn-text")}>{state}</span>
                        </span>
                        <span className="sub">Replica {index + 1}</span>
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

function DomainLinks({ domains }: { domains: AppExtendedModel["domains"] }) {
    if (domains.length === 0) return <span className="text-muted-foreground">None</span>;
    return (
        <ul className="space-y-2">
            {domains.map((appDomain) => {
                const status = appDomainStatusZodModel.catch("ERROR").parse(appDomain.status);
                const address = `${appDomain.hostname}${appDomain.pathPrefix === "/" ? "" : appDomain.pathPrefix}`;
                return (
                    <li key={appDomain.id} className="flex min-w-0 items-center gap-2">
                        {status === "ACTIVE" ? (
                            <a
                                href={`https://${appDomain.hostname}${appDomain.pathPrefix}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex min-w-0 items-center gap-1 font-mono hover:underline"
                            >
                                <span className="truncate">{address}</span>
                                <IconArrowUpRight
                                    aria-hidden="true"
                                    className="size-3.5 shrink-0 text-muted-foreground"
                                />
                            </a>
                        ) : (
                            <span className="truncate font-mono">{address}</span>
                        )}
                        <StatusBadge object="appDomain" status={status} size="sm" />
                    </li>
                );
            })}
        </ul>
    );
}

/**
 * The latest Deployment's word and age; it opens the Deployments tab. A stopped App says Stopped, not Replaced, since
 * it was stopped.
 */
function LastDeployment({ live, everDeployed }: { live?: AppLiveStatusModel; everDeployed: boolean }) {
    const [, openTab] = useTabNavigation();
    if (!live) return everDeployed ? CHECKING : <span className="text-muted-foreground">None yet</span>;
    if (!live.hasDeployment) return <span className="text-muted-foreground">None yet</span>;
    const since = statusSince(live);
    return (
        <button
            type="button"
            onClick={() => openTab("deployments")}
            className="inline-flex items-center gap-2 rounded-sm outline-none hover:underline focus-visible:focus-ring"
        >
            <StatusBadge
                object={latestDeploymentObject(live.deploymentStatus)}
                status={live.deploymentStatus}
                size="sm"
            />
            {since && <RelativeTime at={since} className="text-muted-foreground" />}
        </button>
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
            <DropdownMenuContent align="end" className="w-56">
                {databases.map((database) => (
                    <DropdownMenuItem key={database.id} onSelect={() => choose(database)}>
                        {database.name}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}
