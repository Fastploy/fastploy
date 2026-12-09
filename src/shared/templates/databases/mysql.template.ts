import { Constants } from "@/shared/utils/constants";
import type { AppTemplateContentModel, AppTemplateModel } from "../../model/app-template.model";

function getMysqlAppTemplate(config?: {
    appName?: string;
    dbName?: string;
    dbUsername?: string;
    dbPassword?: string;
    rootPassword?: string;
}): AppTemplateContentModel {
    return {
        inputSettings: [
            {
                key: "containerImageSource",
                label: "Container Image",
                value: "mysql:9.7.4@sha256:8fb11c38b3551e22d50adbb688f027f8ff4ea2d2445aa277c1cc97b4af85ec54",
                isEnvVar: false,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "MYSQL_DATABASE",
                label: "Database Name",
                value: config?.dbName || "mysqldb",
                isEnvVar: true,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "MYSQL_USER",
                label: "Database User",
                value: config?.dbUsername || "mysqluser",
                isEnvVar: true,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "MYSQL_PASSWORD",
                label: "Database Password",
                value: config?.dbPassword || "",
                isEnvVar: true,
                randomGeneratedIfEmpty: true,
            },
            {
                key: "MYSQL_ROOT_PASSWORD",
                label: "Root Password",
                value: config?.rootPassword || "",
                isEnvVar: true,
                randomGeneratedIfEmpty: true,
            },
        ],
        appModel: {
            name: config?.appName || "MySQL",
            appType: "MYSQL",
            sourceType: "CONTAINER",
            containerImageSource: "",
            replicas: 1,
            variables: {},
            inboundTraffic: Constants.DEFAULT_INBOUND_TRAFFIC_DATABASES,
            outboundTraffic: Constants.DEFAULT_OUTBOUND_TRAFFIC_DATABASES,
            healthCheckPeriodSeconds: Constants.DEFAULT_HEALTH_CHECK_PERIOD_SECONDS,
            healthCheckTimeoutSeconds: 5,
            healthCheckFailureThreshold: Constants.DEFAULT_HEALTH_CHECK_FAILURE_THRESHOLD,
        },
        appVolumes: [
            {
                size: Constants.DEFAULT_DATABASE_VOLUME_MB,
                containerMountPath: "/var/lib/mysql",
                shareWithOtherApps: false,
            },
        ],
        appFileMounts: [],
        appPorts: [
            {
                port: 3306,
            },
        ],
    };
}

export const mysqlAppTemplate: AppTemplateModel = {
    name: "MySQL",
    description: "Relational SQL database",
    iconName: "mysql.svg",
    templates: [getMysqlAppTemplate()],
};
