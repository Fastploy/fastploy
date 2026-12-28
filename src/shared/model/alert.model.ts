import type { AlertKind } from "@prisma/client";
import * as z from "zod";

/** Shown before the subject's name. */
export const alertKindLabels: Record<AlertKind, string> = {
    REPLICA_CRASH_LOOP: "Replicas keep crashing",
    REPLICA_OUT_OF_MEMORY: "Replicas ran out of memory",
    IMAGE_PULL_FAILED: "Image cannot be downloaded",
    DEPLOYMENT_FAILED: "Deployment failed",
    SERVER_OFFLINE: "Server offline",
    BACKUP_FAILED: "Backup failed",
    BACKUP_OVERDUE: "Backups overdue",
    CERTIFICATE_FAILED: "HTTPS certificate not issued",
    CERTIFICATE_EXPIRING: "HTTPS certificate expiring",
    VOLUME_FULL: "Volume almost full",
    SERVER_SECURITY_UPDATES: "Security updates waiting",
    SERVER_PORT_EXPOSED: "Port open to the internet",
    SERVER_PORT_BLOCKED: "Port blocked before the Server",
    SERVER_OS_UNSUPPORTED: "Operating system losing security fixes",
    SERVER_SECURITY_RISK: "Critical security finding",
    SYSTEM_UPDATE_FAILED: "System update failed",
    FASTPLOY_UPDATE_FAILED: "Fastploy update failed",
    SERVER_UNHEALTHY: "Server unhealthy",
    VOLUME_UNHEALTHY: "Volume at risk",
    BACKUP_STUCK: "Backup or restore stuck",
    BACKUP_CLEANUP_FAILED: "Old Backups not deleted",
    APP_NOT_RUNNING: "App not running",
    SERVER_CPU_HIGH: "Server CPU high",
    SERVER_MEMORY_HIGH: "Server memory high",
    SERVER_DISK_HIGH: "Server disk filling up",
    APP_CPU_HIGH: "App near its CPU limit",
    APP_MEMORY_HIGH: "App near its memory limit",
    APP_SERVER_ERRORS: "Requests failing",
    APP_SLOW_RESPONSES: "Responses slow",
    SERVER_SIGN_IN: "Someone signed in to a Server",
    CRON_JOB_FAILED: "Cron job failed",
    SERVER_WORK_FAILED: "Server work not recorded",
    COMPUTE_CREDENTIALS_EXPIRING: "Storage credentials expiring",
    STUCK_ON_LOST_SERVER: "App can't leave a lost Server",
    SERVER_VOLUME_SPACE_LOW: "Server low on Volume space",
};

/**
 * A plain sentence first; later lines are what the system said. The Alerts page, the Overview, emails and webhooks all
 * show the two apart.
 */
export function splitDetail(detail: string) {
    const [summary, ...rest] = detail.split("\n");
    return { summary, technical: rest.join("\n").trim() || undefined };
}

export const alertEmailSettingsZodModel = z.object({
    /** Whether the Organization emails its owners and admins at all. */
    organization: z.boolean(),
    /** Whether the signed-in owner or admin receives them. */
    me: z.boolean(),
});

export type AlertEmailSettingsModel = z.infer<typeof alertEmailSettingsZodModel>;
