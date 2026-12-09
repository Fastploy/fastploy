import * as z from "zod";
import { stringToNumber, stringToOptionalNumber } from "@/shared/utils/zod.utils";

/** One wording for the dashboard, the REST API and the server. */
export const AUTOSCALE_NEEDS_CPU =
    "Autoscaling needs a CPU reservation: its CPU target is a share of the CPU each Replica reserves.";

export const appResourceLimitsZodModel = z
    .object({
        memoryReservation: stringToOptionalNumber,
        memoryLimit: stringToOptionalNumber,
        cpuReservation: stringToOptionalNumber,
        cpuLimit: stringToOptionalNumber,
        replicas: stringToNumber,
        autoscalingEnabled: z.boolean(),
        autoscalingMinReplicas: stringToNumber,
        autoscalingMaxReplicas: stringToNumber,
        autoscalingCpuUtilization: stringToNumber,
        availabilityMode: z.enum(["STANDARD", "PREFER_SPREADING", "REQUIRE_SPREADING"]),
    })
    .superRefine((limits, context) => {
        // The server refuses it too; the form says so beside the field before saving.
        if (limits.autoscalingEnabled && !limits.cpuReservation)
            context.addIssue({ code: "custom", path: ["cpuReservation"], message: AUTOSCALE_NEEDS_CPU });
    });

export type AppResourceLimitsModel = z.infer<typeof appResourceLimitsZodModel>;
