import * as z from "zod";
import { stringToOptionalNumber } from "@/shared/utils/zod.utils";

/**
 * What a build may use (MB and millicores) unless the Compute sets otherwise: enough for a Next.js or Railpack
 * build, while the reservation still fits beside Apps on a small Server.
 */
export const BUILD_RESOURCE_DEFAULTS = {
    memoryLimit: 6144,
    memoryReservation: 1024,
    cpuLimit: 4000,
    cpuReservation: 1000,
} as const;

export const buildSettingsZodModel = z
    .object({
        memoryReservation: stringToOptionalNumber.transform(
            (value) => value ?? BUILD_RESOURCE_DEFAULTS.memoryReservation,
        ),
        memoryLimit: stringToOptionalNumber.transform((value) => value ?? BUILD_RESOURCE_DEFAULTS.memoryLimit),
        cpuReservation: stringToOptionalNumber.transform((value) => value ?? BUILD_RESOURCE_DEFAULTS.cpuReservation),
        cpuLimit: stringToOptionalNumber.transform((value) => value ?? BUILD_RESOURCE_DEFAULTS.cpuLimit),
        buildServer: z.string().optional().nullable(),
    })
    .superRefine((settings, ctx) => {
        if (settings.memoryReservation > settings.memoryLimit) {
            ctx.addIssue({
                code: "custom",
                path: ["memoryReservation"],
                message: "Memory reservation must not exceed its limit.",
            });
        }
        if (settings.cpuReservation > settings.cpuLimit) {
            ctx.addIssue({
                code: "custom",
                path: ["cpuReservation"],
                message: "CPU reservation must not exceed its limit.",
            });
        }
    });

export type BuildSettingsModel = z.infer<typeof buildSettingsZodModel>;
