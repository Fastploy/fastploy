import type { AppDomainStatus } from "@/shared/model/app-domain.model";
import type { BuildJobStatus } from "@/shared/model/build-job";
import type { DeploymentStatus as AppStatus } from "@/shared/model/deployment-info.model";
import { enumLabel } from "@/shared/utils/enum-label.utils";
import { isInProgress, type StatusTone, statusTone } from "./tone";

/**
 * Every status each object can have, the word it shows, its tone and what it means. One status per object, one badge
 * (`<StatusBadge object status />`), and never colour alone: the badge always shows the word and an icon.
 * Each map is checked against its object's statuses with `satisfies`, so a status added to a model fails the typecheck
 * until it has words here.
 */
type StatusEntry = {
    label: string;
    tone: StatusTone;
    /** What the status means, for a tooltip or a screen reader. */
    description: string;
    /** Work in flight: the badge shows a spinner. */
    busy?: boolean;
};

type Entries<Status extends string> = Record<Status, StatusEntry>;

const entry = (label: string, tone: StatusTone, description: string, busy?: true): StatusEntry =>
    busy ? { label, tone, description, busy } : { label, tone, description };

/** A Deployment as an event in a history: AppDeployment.status. */
export type DeploymentRecordStatus =
    | "PENDING"
    | "BUILDING"
    | "DEPLOYING"
    | "APPLIED"
    | "SUPERSEDED"
    | "ERROR"
    | "CANCELLED";
const deployment = {
    PENDING: entry("Queued", "info", "Waiting for its turn to build or roll out.", true),
    BUILDING: entry("Building", "info", "Its image is being built.", true),
    DEPLOYING: entry("Deploying", "info", "Its Replicas are rolling out.", true),
    APPLIED: entry("Deployed", "success", "This is the version that runs.", undefined),
    SUPERSEDED: entry("Replaced", "neutral", "A later Deployment replaced it.", undefined),
    ERROR: entry("Failed", "destructive", "It stopped with an error; the previous version kept running.", undefined),
    CANCELLED: entry("Cancelled", "neutral", "Someone cancelled it before it went live.", undefined),
    // Not stored: the Deployment an App's list marks as the one serving now.
    LIVE: entry("Live", "success", "This is the version that serves now.", undefined),
} satisfies Entries<DeploymentRecordStatus | "LIVE">;

/**
 * A Deployment's status where it is reported in its App's words (deployment-info.model's DeploymentStatus: an App's
 * history, the REST API and the CLI, the activity list, a Stack's Deployments): the one that runs is DEPLOYED, one a
 * later one replaced SHUTDOWN. Each reads as the stored status it stands for, so a Deployment has one word everywhere.
 */
const DEPLOYMENT_IN_APP_WORDS: Record<string, DeploymentRecordStatus> = {
    DEPLOYED: "APPLIED",
    SHUTDOWN: "SUPERSEDED",
    SHUTTING_DOWN: "SUPERSEDED",
};

/** An App's live state, from its newest Deployment and Replicas (deployment-info.model's DeploymentStatus). */
const app = {
    DEPLOYED: entry("Running", "success", "Its Replicas run the deployed version.", undefined),
    DEPLOYING: entry("Deploying", "info", "A new version is rolling out.", true),
    BUILDING: entry("Building", "info", "A new version is being built.", true),
    PENDING: entry("Queued", "info", "A deploy waits for its turn.", true),
    SHUTTING_DOWN: entry("Stopping", "info", "Its Replicas are stopping.", true),
    SHUTDOWN: entry("Stopped", "neutral", "No Replica runs.", undefined),
    ERROR: entry("Failed", "destructive", "Its last deploy failed or its Replicas crash.", undefined),
    CANCELLED: entry("Cancelled", "neutral", "Its last deploy was cancelled.", undefined),
    UNKNOWN: entry("Unknown", "neutral", "Fastploy can't reach its Servers to tell, or they were lost.", undefined),
    UPGRADING: entry(
        "Upgrading",
        "info",
        "Fastploy stopped it to upgrade its PostgreSQL; it starts again after.",
        true,
    ),
    RESTORING: entry("Restoring", "info", "Fastploy stopped it to restore its Volume; it starts again after.", true),
    MOVING: entry("Moving", "info", "Fastploy stopped it to move its Volume; it starts again after.", true),
} satisfies Entries<AppStatus>;

/** A Build: build-job's status. */
const build = {
    PENDING: entry("Queued", "info", "Waiting for a builder.", true),
    RUNNING: entry("Building", "info", "The image is being built.", true),
    SUCCEEDED: entry("Built", "success", "The image is ready.", undefined),
    FAILED: entry("Failed", "destructive", "The build stopped with an error.", undefined),
    UNKNOWN: entry("Unknown", "neutral", "Fastploy can't tell how the build went.", undefined),
} satisfies Entries<BuildJobStatus>;

/** A Replica: its phase. */
type ReplicaStatus = "PENDING" | "RUNNING" | "SUCCEEDED" | "FAILED" | "UNKNOWN";
const replica = {
    PENDING: entry("Starting", "info", "Waiting to be scheduled or pulling its image.", true),
    RUNNING: entry("Running", "success", "It runs.", undefined),
    SUCCEEDED: entry("Done", "neutral", "It ran to completion.", undefined),
    FAILED: entry("Failed", "destructive", "It exited with an error.", undefined),
    UNKNOWN: entry("Unknown", "neutral", "Its Server doesn't report it.", undefined),
} satisfies Entries<ReplicaStatus>;

/** A Stack's lifecycle: Stack.lifecycleStatus. */
type StackStatus =
    | "IDLE"
    | "DEPLOYING"
    | "RUNNING"
    | "STARTING"
    | "STOPPING"
    | "STOPPED"
    | "RESTARTING"
    | "DELETING"
    | "ERROR";
const stack = {
    IDLE: entry("Not deployed", "neutral", "Nothing of it has been deployed yet.", undefined),
    DEPLOYING: entry("Deploying", "info", "Its services are rolling out.", true),
    RUNNING: entry("Running", "success", "Its services run.", undefined),
    STARTING: entry("Starting", "info", "Its services are starting.", true),
    STOPPING: entry("Stopping", "info", "Its services are stopping.", true),
    STOPPED: entry("Stopped", "neutral", "Its services are stopped.", undefined),
    RESTARTING: entry("Restarting", "info", "Its services are restarting.", true),
    DELETING: entry("Deleting", "info", "It is being deleted.", true),
    ERROR: entry("Failed", "destructive", "Its last change failed.", undefined),
} satisfies Entries<StackStatus>;

/** A Stack's deploy: StackDeployment.status. */
type StackDeploymentStatus = "PENDING" | "DEPLOYING" | "DEPLOYED" | "ERROR";
const stackDeployment = {
    PENDING: entry("Queued", "info", "Waiting for its turn.", true),
    DEPLOYING: entry("Deploying", "info", "Its services are rolling out.", true),
    DEPLOYED: entry("Deployed", "success", "Every service rolled out.", undefined),
    ERROR: entry("Failed", "destructive", "A service failed to roll out.", undefined),
} satisfies Entries<StackDeploymentStatus>;

/** A Compute: Compute.status. Every state before it connects reads as setup. */
type ComputeStatus = "CONNECTING" | "READY" | "UNREACHABLE" | "DECOMMISSIONING";
const compute = {
    CONNECTING: entry("Setup pending", "warning", "Its first Server hasn't connected yet.", true),
    READY: entry("Connected", "success", "Fastploy reaches its cluster.", undefined),
    UNREACHABLE: entry("Needs attention", "destructive", "Fastploy can't reach its cluster.", undefined),
    DECOMMISSIONING: entry("Removing", "warning", "Its Servers are being cleaned and removed.", true),
} satisfies Entries<ComputeStatus>;

/** A Server: ComputeNode.status. */
type ServerStatus = "ENROLLING" | "ACTIVE" | "OFFLINE" | "DECOMMISSIONING" | "CLEANED" | "ERROR";
const server = {
    ENROLLING: entry("Joining", "info", "It is installing Fastploy OS and joining its Compute.", true),
    ACTIVE: entry("Online", "success", "It runs Replicas for its Compute.", undefined),
    OFFLINE: entry("Offline", "destructive", "Its Agent stopped reporting.", undefined),
    DECOMMISSIONING: entry("Removing", "info", "It is being drained and cleaned.", true),
    CLEANED: entry("Removed", "neutral", "It left its Compute.", undefined),
    ERROR: entry("Failed", "destructive", "Joining or removing it failed.", undefined),
} satisfies Entries<ServerStatus>;

/** A Domain as its list shows it, from its verification, its records and its Cloudflare connection. */
export type DomainBadgeStatus =
    | "CHECKING"
    | "CONNECTED"
    | "VERIFYING"
    | "WAITING"
    | "SETTING_UP"
    | "UNCHECKED"
    | "RETRYING"
    | "ATTENTION"
    | "CLOUDFLARE_REFUSED";
const domain = {
    CHECKING: entry("Checking DNS", "neutral", "Fastploy is reading its DNS records.", true),
    CONNECTED: entry("Connected", "success", "Verified, and its records point at the Servers.", undefined),
    VERIFYING: entry("Verifying", "info", "Fastploy is checking that you own it.", true),
    WAITING: entry("Waiting for DNS", "warning", "Its records don't point at the Servers yet.", true),
    SETTING_UP: entry("Setting up", "warning", "Fastploy is writing its records in Cloudflare.", true),
    UNCHECKED: entry("DNS not checked", "warning", "Its records haven't been checked yet.", undefined),
    RETRYING: entry("Retrying", "neutral", "The last check failed; Fastploy tries again.", true),
    ATTENTION: entry("Needs attention", "warning", "Its records point elsewhere.", undefined),
    CLOUDFLARE_REFUSED: entry(
        "Needs attention",
        "warning",
        "Cloudflare refuses the connection that writes its records.",
        undefined,
    ),
} satisfies Entries<DomainBadgeStatus>;

/** An App's domain: app-domain.model's AppDomainStatus. */
const appDomain = {
    PENDING_VERIFICATION: entry("Waiting for DNS", "warning", "Its domain isn't verified yet.", undefined),
    PENDING_DNS: entry("Waiting for DNS", "warning", "Its record doesn't point at the Servers yet.", undefined),
    ISSUING_CERTIFICATE: entry("Securing", "info", "Its TLS certificate is being issued.", undefined),
    WAITING_FOR_DEPLOYMENT: entry("Deploy to go live", "info", "It goes live with the App's next deploy.", undefined),
    APP_STOPPED: entry("App stopped", "neutral", "Its App is stopped. Start the App to serve it.", undefined),
    STARTING: entry("Starting", "info", "Its App is starting; it goes live once its Replicas are ready.", undefined),
    ACTIVE: entry("Live", "success", "It answers over HTTPS.", undefined),
    ERROR: entry("Needs attention", "destructive", "It can't be served; its details say why.", undefined),
} satisfies Entries<AppDomainStatus>;

/** A run of a Backup schedule, a restore and a verification share these states (BackupRun, RestoreRun). */
type RunStatus =
    | "PREPARING"
    | "PENDING"
    | "RUNNING"
    | "FINALIZING"
    | "CANCELLING"
    | "COMPLETED"
    | "FAILED"
    | "CANCELLED";
const backupRun = {
    PREPARING: entry("Queued", "info", "Waiting for its turn.", true),
    PENDING: entry("Queued", "info", "Waiting for its turn.", true),
    RUNNING: entry("Running", "info", "The Backup is being taken.", true),
    FINALIZING: entry("Running", "info", "The Backup is being stored.", true),
    CANCELLING: entry("Cancelling", "info", "It stops at the next safe point.", true),
    COMPLETED: entry("Done", "success", "The Backup is stored.", undefined),
    FAILED: entry("Failed", "destructive", "No Backup was stored; its details say why.", undefined),
    CANCELLED: entry("Cancelled", "neutral", "Someone cancelled it.", undefined),
} satisfies Entries<RunStatus>;

const restoreRun = {
    PREPARING: entry("Restoring", "info", "A safety Backup of what it replaces is being taken.", true),
    PENDING: entry("Restoring", "info", "Waiting for its turn.", true),
    RUNNING: entry("Restoring", "info", "The Backup is being restored.", true),
    FINALIZING: entry("Restoring", "info", "The App is being started on the restored data.", true),
    CANCELLING: entry("Restoring", "info", "It stops at the next safe point.", true),
    COMPLETED: entry("Restored", "success", "The data is back.", undefined),
    FAILED: entry("Restore failed", "destructive", "The data wasn't changed; its details say why.", undefined),
    CANCELLED: entry("Restore cancelled", "neutral", "Someone cancelled it.", undefined),
} satisfies Entries<RunStatus>;

/** A restore on another Server after a Server loss: ServerLossRecovery.phase. */
const serverLossRecovery = {
    RESTORING: entry("Restoring", "info", "The Volumes are being restored on the other Server.", true),
    DEPLOYING: entry("Starting", "info", "The Apps are starting on the other Server.", true),
    DATABASE: entry("Restoring", "info", "The database's Backup is being restored into it.", true),
    COMPLETED: entry("Restored", "success", "It runs on the other Server.", undefined),
    FAILED: entry("Failed", "destructive", "Its details say why.", undefined),
} satisfies Entries<"RESTORING" | "DEPLOYING" | "DATABASE" | "COMPLETED" | "FAILED">;

/** A Volume's restore point on its Server: VolumeSnapshot.state, as the Storage tab lists it. */
const restorePoint = {
    PENDING: entry("Saving", "info", "The Server is saving the Volume as it is now.", true),
    READY: entry("Ready", "success", "The Volume can be brought back to it.", undefined),
    FAILED: entry("Not saved", "destructive", "The Server couldn't save it; its details say why.", undefined),
} satisfies Entries<"PENDING" | "READY" | "FAILED">;

/** A Backup's verification: BackupVerification.status. */
type VerificationStatus = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
const verification = {
    PENDING: entry("Queued", "info", "Waiting for its turn.", true),
    RUNNING: entry("Verifying", "info", "The Backup is being restored into a scratch copy.", true),
    COMPLETED: entry("Verified", "success", "The Backup restores.", undefined),
    FAILED: entry("Verify failed", "destructive", "The Backup didn't restore; its details say why.", undefined),
    CANCELLED: entry("Cancelled", "neutral", "Someone cancelled it.", undefined),
} satisfies Entries<VerificationStatus>;

/** An Alert: open until what raised it resolves. */
type AlertStatus = "OPEN" | "RESOLVED";
const alert = {
    OPEN: entry("Open", "destructive", "What raised it still holds.", undefined),
    RESOLVED: entry("Resolved", "neutral", "What raised it no longer holds.", undefined),
} satisfies Entries<AlertStatus>;

/** A connection to Git, a registry, storage, Cloudflare or Zeeli Vault: usable, or refused by the other side. */
type ConnectionStatus = "CONNECTED" | "NOT_CONNECTED" | "REFUSED";
const integrationConnection = {
    CONNECTED: entry("Connected", "success", "Fastploy can use it.", undefined),
    NOT_CONNECTED: entry("Not connected", "neutral", "Connect it to use it.", undefined),
    REFUSED: entry("Needs attention", "warning", "The other side refuses it; connect it again.", undefined),
} satisfies Entries<ConnectionStatus>;

/**
 * What the operator console lists: an Organization's platform status, and the outcome of each run, deployment,
 * audit entry, maintenance window and platform setting. A state it doesn't list reads as its own word.
 */
type OperatorStatus =
    | "ACTIVE"
    | "SUSPENDED"
    | "PENDING"
    | "PREPARING"
    | "RUNNING"
    | "FINALIZING"
    | "APPLIED"
    | "SUPERSEDED"
    | "ERROR"
    | "FAILURE"
    | "FAILED"
    | "COMPLETED"
    | "SUCCESS"
    | "CONFIGURED"
    | "MISSING";
const operator = {
    ACTIVE: entry("Active", "success", "In use.", undefined),
    SUSPENDED: entry("Suspended", "warning", "Its people can't sign in to it.", undefined),
    PENDING: entry("Queued", "info", "Waiting for its turn.", true),
    PREPARING: entry("Queued", "info", "Waiting for its turn.", true),
    RUNNING: entry("Running", "info", "Under way.", true),
    FINALIZING: entry("Running", "info", "Under way.", true),
    APPLIED: entry("Deployed", "success", "The version that runs.", undefined),
    SUPERSEDED: entry("Replaced", "neutral", "A later one replaced it.", undefined),
    ERROR: entry("Failed", "destructive", "It stopped with an error.", undefined),
    FAILURE: entry("Failed", "destructive", "It stopped with an error.", undefined),
    FAILED: entry("Failed", "destructive", "It stopped with an error.", undefined),
    COMPLETED: entry("Done", "success", "It finished.", undefined),
    SUCCESS: entry("Done", "success", "It finished.", undefined),
    CONFIGURED: entry("Configured", "success", "It is set.", undefined),
    MISSING: entry("Missing", "destructive", "It isn't set.", undefined),
} satisfies Entries<OperatorStatus>;

/** A person's account. */
type UserStatus = "ACTIVE" | "BANNED";
const user = {
    ACTIVE: entry("Active", "success", "They can sign in.", undefined),
    BANNED: entry("Suspended", "warning", "They can't sign in.", undefined),
} satisfies Entries<UserStatus>;

/** An invitation to an Organization or the platform team. */
export type InvitationStatus = "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED";
const invitation = {
    PENDING: entry("Pending", "info", "Its link works until it expires.", undefined),
    ACCEPTED: entry("Accepted", "success", "They joined.", undefined),
    REVOKED: entry("Revoked", "neutral", "Its link no longer works.", undefined),
    EXPIRED: entry("Expired", "neutral", "Its link lapsed; send a new one.", undefined),
} satisfies Entries<InvitationStatus>;

export const STATUS_REGISTRY = {
    deployment,
    app,
    build,
    replica,
    stack,
    stackDeployment,
    compute,
    server,
    domain,
    appDomain,
    backupRun,
    restoreRun,
    serverLossRecovery,
    restorePoint,
    verification,
    alert,
    integrationConnection,
    operator,
    user,
    invitation,
} as const;

export type StatusObject = keyof typeof STATUS_REGISTRY;

/**
 * A status the object doesn't list (a value from an older release, or one the operator console passes through) reads as
 * its own word in its generic tone.
 */
export function describeStatus(object: StatusObject, status: string | null | undefined): StatusEntry {
    const given = (status ?? "UNKNOWN").toUpperCase();
    const key = (object === "deployment" && DEPLOYMENT_IN_APP_WORDS[given]) || given;
    const entries: Record<string, StatusEntry> = STATUS_REGISTRY[object];
    if (Object.hasOwn(entries, key)) return entries[key] as StatusEntry;
    if (object === "compute") return compute.CONNECTING;
    const busy = isInProgress(key);
    return { label: enumLabel(key), tone: statusTone(key), description: "", ...(busy && { busy }) };
}

/**
 * The vocabulary for an App's latest Deployment as its live status reports it. A stopped App's latest Deployment is
 * SHUTDOWN or SHUTTING_DOWN because the App stopped, not because a newer one replaced it, so it reads as the App does
 * (Stopped, Stopping) rather than Replaced.
 */
export function latestDeploymentObject(status: string | null | undefined): "app" | "deployment" {
    return status === "SHUTDOWN" || status === "SHUTTING_DOWN" ? "app" : "deployment";
}

/** An App whose deletion is queued or running; a failed one waits for a retry instead. */
export function isDeleting(app: { deletionStatus?: string | null }): boolean {
    return app.deletionStatus === "PENDING" || app.deletionStatus === "RUNNING";
}
