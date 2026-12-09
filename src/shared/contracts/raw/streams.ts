import * as z from "zod";
import { defineContract, rawResponse } from "@/shared/api/contract";

/** They run the API's pipeline and read the session from the database; an open stream re-checks it every 30 seconds. */
export const streamContracts = {
    streamBuildLogs: defineContract({
        surface: "raw",
        kind: "stream",
        method: "POST",
        path: "/api/build-logs",
        summary: "Stream a Deployment's build log from an offset",
        body: z.object({
            deploymentId: z.string().uuid(),
            offset: z.number().int().nonnegative().safe().default(0),
        }),
        response: rawResponse,
        access: { kind: "inHandler", reason: "The Deployment is named in the body; its App is authorized." },
    }),
    streamDeploymentStatus: defineContract({
        surface: "raw",
        kind: "stream",
        method: "GET",
        path: "/api/deployment-status",
        summary: "Stream the live status of every App the person may read",
        response: rawResponse,
        access: { kind: "signedIn" },
    }),
    streamBackupStatus: defineContract({
        surface: "raw",
        kind: "stream",
        method: "GET",
        path: "/api/backup-status",
        summary: "Stream the Organization's Backups as they change",
        response: rawResponse,
        access: { kind: "backups" },
    }),
    streamReplicaLogs: defineContract({
        surface: "raw",
        kind: "stream",
        method: "POST",
        path: "/api/replica-logs",
        summary: "Stream a Replica's logs",
        body: z.object({
            replicaId: z.string().optional(),
            linesCount: z.number().int().min(1).max(5_000).optional().default(100),
            sinceSeconds: z.number().int().min(1).max(2_592_000).optional(),
            sinceTime: z.string().datetime().optional(),
        }),
        response: rawResponse,
        access: { kind: "inHandler", reason: "The Replica is named in the body; its App is authorized." },
    }),
    downloadVolumeData: defineContract({
        surface: "raw",
        kind: "raw",
        method: "GET",
        path: "/api/volume-data-download",
        summary: "Download a Volume's data prepared earlier, by the ticket issued to the same person",
        query: z.object({ ticket: z.string().optional() }),
        response: rawResponse,
        // An operator exports a Volume of an Organization they are no member of.
        access: { kind: "signedIn", withoutOrganization: true },
    }),
};
