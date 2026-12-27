import * as z from "zod";
import { stringToNumber } from "@/shared/utils/zod.utils";

/**
 * Whether an App with these Volumes updates without downtime. A Volume mounted by one Replica cannot be
 * mounted by the new Replica while the old one runs, so such an App stops before its new version starts.
 */
export function rollsWithoutDowntime(volumes: { sharedAccess: boolean }[]) {
    return volumes.every((volume) => volume.sharedAccess);
}

/** In MB: what a Volume may grow to by itself unless someone chose otherwise, as the database's default. */
export const DEFAULT_LARGEST_VOLUME_MB = 100 * 1024;

export const appVolumeEditZodModel = z
    .object({
        /** Absolute, as fastploy.yaml's mount paths: the Server mounts nothing at a relative path. */
        containerMountPath: z.string().trim().startsWith("/", "Enter a mount path that starts with /, like /data."),
        /** In MB. */
        size: stringToNumber.pipe(z.number().positive("Storage size must be greater than zero.")),
        /** In MB: what it may grow to by itself; at `size`, it never does. */
        maxSize: stringToNumber.pipe(z.number().int().positive().max(1_073_741_824)).optional(),
        sharedAccess: z.boolean().default(false),
        readOnly: z.boolean().default(false),
        shareWithOtherApps: z.boolean().optional().default(false),
        sharedVolumeId: z.string().nullish(),
    })
    .superRefine(({ size, maxSize }, context) => {
        if (maxSize !== undefined && maxSize < size)
            context.addIssue({
                code: "custom",
                path: ["maxSize"],
                message: "The largest size is the storage size or more. At the storage size, the Volume never grows.",
            });
        if (!Number.isSafeInteger(size)) {
            context.addIssue({
                code: "custom",
                path: ["size"],
                message: "Storage size must be a whole number of MB.",
            });
        }
        if (size > 1_073_741_824) {
            context.addIssue({
                code: "too_big",
                origin: "number",
                maximum: 1_073_741_824,
                inclusive: true,
                path: ["size"],
                message: "Storage size cannot exceed 1 PB.",
            });
        }
    });

export type AppVolumeEditModel = z.infer<typeof appVolumeEditZodModel>;
