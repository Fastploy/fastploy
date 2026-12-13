import { IconArrowUpRight, IconPlus } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppPageView } from "@/shared/contracts/app/apps";
import { appDomainStatusZodModel } from "@/shared/model/app-domain.model";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { type ReplicaPlacement, replicaLabel } from "@/shared/model/replica-info.model";
import { latestDeploymentObject } from "@/shared/status/registry";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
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
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";

const CHECKING = <span className="text-muted-foreground">Checking…</span>;

type Connection = AppPageView["connectsTo"][number];
type ProjectApp = AppPageView["projectApps"][number];

/**
 * What is true about the App right now, one fact a row: its Replicas, its domains, its last Deployment and the Apps
 * its variables connect it to.
 */
export default function AppStatusSummary({
    app,
    everDeployed,
    connectsTo,
    projectApps = [],
    readonly = true,
}: {
    app: AppExtendedModel;
    everDeployed: boolean;
    connectsTo: Connection[];
    /** The Project's Apps, whose databases of this Environment the App can connect to. */
    projectApps?: ProjectApp[];
    readonly?: boolean;
}) {
    const live = useAppStatus((state) => state.appStatus.get(app.id));
    return (
        <dl className="divide-y">
            <StatusRow label="Replicas">
                <ReplicaCount live={live} everDeployed={everDeployed} />
                {!!live?.replicas && <ReplicaPlacementList replicas={live.placement} />}
            </StatusRow>
            {app.appType === "APP" && (
                <StatusRow label="Domains">
                    <DomainLinks domains={app.domains} />
                </StatusRow>
            )}
            <StatusRow label="Last Deployment">
                <LastDeployment live={live} everDeployed={everDeployed} />
            </StatusRow>
            {app.appType === "APP" && (
                <StatusRow label="Connects to">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                        <Connections app={app} connections={connectsTo} />
                        {!readonly && (
                            <ConnectDatabase
                                app={app}
                                databases={projectApps.filter(
                                    (candidate) =>
                                        candidate.appType !== "APP" &&
                                        candidate.environmentId === app.environmentId &&
                                        !connectsTo.some(({ appId }) => appId === candidate.id),
                                )}
                            />
                        )}
                    </div>
                </StatusRow>
            )}
        </dl>
    );
}

function StatusRow({ label, children }: { label: string; children: ReactNode }) {
    return (
        <div className="grid grid-cols-[8rem_minmax(0,1fr)] gap-4 py-3">
            <dt className="text-copy-13 text-muted-foreground">{label}</dt>
            <dd className="min-w-0 text-copy-13">{children}</dd>
        </div>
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
    const note = notReadyNote(live);
    const confirming = confirmingNote(live);
    return (
        <>
            <span className={cn("tabular-nums", note && "text-warning")}>{summary}</span>
            {note && <p className="mt-1 text-muted-foreground">{note}</p>}
            {confirming && <p className="mt-1 text-muted-foreground">{confirming}</p>}
            {partlyReady(live) && live?.notReadyReason && (
                <details className="mt-1">
                    <summary className="w-fit cursor-pointer text-tertiary hover:text-foreground">
                        Technical details
                    </summary>
                    <p className="whitespace-pre-wrap wrap-anywhere pt-1 font-mono text-muted-foreground">
                        {live.notReadyReason}
                    </p>
                </details>
            )}
        </>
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

/** Each Replica with the Server it runs on and its state, from the same live status as the count above it. */
function ReplicaPlacementList({ replicas }: { replicas?: ReplicaPlacement[] }) {
    if (!replicas?.length) return null;
    return (
        <ul aria-label="Replica placement" className="mt-2 space-y-1">
            {replicas.map((replica, index) => {
                const state = replicaState(replica);
                return (
                    <li key={replica.replicaId} className="flex min-w-0 flex-wrap gap-x-2">
                        <span>Replica {index + 1}</span>
                        <span className="min-w-0 truncate text-muted-foreground">on {replica.serverName}</span>
                        <span className={cn(state === "Ready" ? "text-success" : "text-warning")}>{state}</span>
                    </li>
                );
            })}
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
                    <IconPlus /> Connect a database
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
