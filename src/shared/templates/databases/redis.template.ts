import { Constants } from "@/shared/utils/constants";
import type { AppTemplateContentModel, AppTemplateModel } from "../../model/app-template.model";

/**
 * Every Redis, alone or inside another template, gets a generated password. It is an App variable, delivered
 * in the Deployment's sealed bundle; the arguments only name it, so it never sits in the App's settings or the
 * runtime spec. The append-only file keeps every write, so queued jobs survive a crash or a lost Server.
 */
function getRedisAppTemplate(config?: { appName?: string }): AppTemplateContentModel {
    return {
        inputSettings: [
            {
                key: "containerImageSource",
                label: "Container Image",
                value: "redis:8.10.2-alpine@sha256:3811787313eba226a2ef38658c6ccb91cd5e110edc89c37767de373120a0e5a0",
                isEnvVar: false,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "REDIS_PASSWORD",
                label: "Password",
                value: "",
                isEnvVar: true,
                randomGeneratedIfEmpty: true,
            },
        ],
        appModel: {
            name: config?.appName || "Redis",
            appType: "REDIS",
            sourceType: "CONTAINER",
            containerImageSource: "",
            replicas: 1,
            inboundTraffic: Constants.DEFAULT_INBOUND_TRAFFIC_DATABASES,
            outboundTraffic: Constants.DEFAULT_OUTBOUND_TRAFFIC_DATABASES,
            variables: {},
            healthCheckPeriodSeconds: Constants.DEFAULT_HEALTH_CHECK_PERIOD_SECONDS,
            healthCheckTimeoutSeconds: 5,
            healthCheckFailureThreshold: Constants.DEFAULT_HEALTH_CHECK_FAILURE_THRESHOLD,
            containerCommand: "redis-server",
            containerArgs: '["--requirepass", "$(REDIS_PASSWORD)", "--appendonly", "yes"]',
        },
        appVolumes: [
            {
                size: Constants.DEFAULT_DATABASE_VOLUME_MB,
                containerMountPath: "/data",
                shareWithOtherApps: false,
            },
        ],
        appFileMounts: [],
        appPorts: [
            {
                port: 6379,
            },
        ],
    };
}

export const redisAppTemplate: AppTemplateModel = {
    name: "Redis",
    description: "In-memory cache, queue and key-value store",
    iconName: "https://cdn.simpleicons.org/redis",
    templates: [getRedisAppTemplate()],
};
