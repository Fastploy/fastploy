import * as z from "zod";
import { AppModel } from "./prisma.model";
import { stopGracePeriodZodModel, stopSignalZodModel } from "./stop-signal.model";
import { trafficRule } from "./traffic-rule.model";

const healthCommand = z.string().refine((value) => {
    try {
        return z
            .tuple([z.string().min(1)])
            .rest(z.string())
            .safeParse(JSON.parse(value)).success;
    } catch {
        return false;
    }
}, "Enter a JSON array with a nonempty command followed by its arguments.");

/** Portable App settings. Identity, credentials, and resource ownership stay server-controlled. */
export const appConfigurationZodModel = AppModel.pick({
    replicas: true,
    cpuReservation: true,
    cpuLimit: true,
    memoryReservation: true,
    memoryLimit: true,
    autoscalingEnabled: true,
    autoscalingMinReplicas: true,
    autoscalingMaxReplicas: true,
    autoscalingCpuUtilization: true,
    availabilityMode: true,
    securityContextRunAsUser: true,
    securityContextRunAsGroup: true,
    securityContextFsGroup: true,
    healthChechHttpGetPath: true,
    healthCheckHttpScheme: true,
    healthCheckHttpHeadersJson: true,
    healthCheckHttpPort: true,
    healthCheckTcpPort: true,
    healthCheckPeriodSeconds: true,
    healthCheckTimeoutSeconds: true,
    healthCheckFailureThreshold: true,
})
    .partial()
    .extend({
        autoscalingMinReplicas: z.number().int().min(1).optional(),
        autoscalingMaxReplicas: z.number().int().min(1).optional(),
        autoscalingCpuUtilization: z.number().int().min(1).max(100).optional(),
        availabilityMode: z.enum(["STANDARD", "PREFER_SPREADING", "REQUIRE_SPREADING"]).optional(),
        healthCheckPeriodSeconds: z.number().int().min(1).optional(),
        healthCheckTimeoutSeconds: z.number().int().min(1).optional(),
        healthCheckFailureThreshold: z.number().int().min(1).optional(),
        healthCheckHttpPort: z.number().int().min(1).max(65535).nullable().optional(),
        healthCheckTcpPort: z.number().int().min(1).max(65535).nullable().optional(),
        securityContextRunAsUser: z.number().int().min(0).nullable().optional(),
        securityContextRunAsGroup: z.number().int().min(0).nullable().optional(),
        securityContextFsGroup: z.number().int().min(0).nullable().optional(),
        appType: z.enum(["APP", "POSTGRES", "MYSQL", "MARIADB", "MONGODB", "CLICKHOUSE", "REDIS"]).optional(),
        replicas: z.number().int().min(0).optional(),
        cpuReservation: z.number().int().positive().nullable().optional(),
        cpuLimit: z.number().int().positive().nullable().optional(),
        memoryReservation: z.number().int().positive().nullable().optional(),
        memoryLimit: z.number().int().positive().nullable().optional(),
        inboundTraffic: trafficRule.optional(),
        outboundTraffic: trafficRule.optional(),
        healthCheckCommand: healthCommand.nullable().optional(),
        healthCheckStartPeriodSeconds: z.number().int().min(0).optional(),
        healthCheckStartIntervalSeconds: z.number().int().min(1).optional(),
        stopSignal: stopSignalZodModel.nullable().optional(),
        stopGracePeriodSeconds: stopGracePeriodZodModel.nullable().optional(),
    })
    .strict();

const volumeConfigurationZodModel = z.strictObject({
    size: z.number().int().positive().optional(),
});

export const composePlatformConfigurationZodModel = appConfigurationZodModel.extend({
    volumes: z.record(z.string(), volumeConfigurationZodModel).optional(),
});

export type AppConfiguration = z.infer<typeof appConfigurationZodModel>;
