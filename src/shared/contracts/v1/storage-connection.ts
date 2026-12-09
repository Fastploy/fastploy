import * as z from "zod";
import { defineContract } from "@/shared/api/contract";

const storageConnectionZodModel = z.object({
    name: z.string(),
    /** `fastploy` for Fastploy Backups, `own` for a bucket of the Organization's. */
    kind: z.enum(["fastploy", "own"]),
    /** Where backups go when fastploy.yaml names no storage. */
    default: z.boolean(),
    /** Fastploy Backups only; the allowance is 10 GB per Server and counts Continuous PostgreSQL WAL. */
    usage: z.object({ usedBytes: z.number(), allowanceBytes: z.number() }).optional(),
    /** As the latest daily listing found it. */
    computes: z.array(
        z.object({
            name: z.string(),
            /** When its image storage is this one. */
            imagesBytes: z.number(),
            continuousBackupsBytes: z.number(),
            measuredAt: z.date(),
        }),
    ),
});

export const storageConnectionContracts = {
    listStorageConnections: defineContract({
        surface: "v1",
        method: "GET",
        path: "/storage-connections",
        summary: "Where backups can go: Fastploy Backups and the Organization's own buckets, by name",
        response: z.array(storageConnectionZodModel),
        access: { kind: "signedIn" },
    }),
};
