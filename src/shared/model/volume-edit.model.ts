import * as z from "zod";
import { stringToNumber } from "@/shared/utils/zod.utils";

/**
 * Whether an App with these Volumes updates without downtime. A Volume mounted by one Replica cannot be
 * mounted by the new Replica while the old one runs, so such an App stops before its new version starts: the brief
 * stop in which a larger size is applied too.
 */
export function rollsWithoutDowntime(volumes: { sharedAccess: boolean }[]) {
    return volumes.every((volume) => volume.sharedAccess);
}

export const appVolumeEditZodModel = z
    .object({
        /** Absolute, as fastploy.yaml's mount paths: the Server mounts nothing at a relative path. */
        containerMountPath: z.string().trim().startsWith("/", "Enter a mount path that starts with /, like /data."),
        /** In MB. */
        size: stringToNumber.pipe(z.number().positive("Storage size must be greater than zero.")),
        sharedAccess: z.boolean().default(false),
        readOnly: z.boolean().default(false),
        shareWithOtherApps: z.boolean().optional().default(false),
        sharedVolumeId: z.string().nullish(),
    })
    .superRefine(({ size }, context) => {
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
