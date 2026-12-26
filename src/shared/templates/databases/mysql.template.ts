import { Constants } from "@/shared/utils/constants";
import type { AppTemplateContentModel, AppTemplateModel } from "../../model/app-template.model";

/** 9.7 and 8.4, both long-term support series whose clients the backup runner carries. */
const mysqlVersions = [
    {
        release: "9.7.4.1",
        image: "mysql:9.7.4.1@sha256:5f4a2cb7e07ec00c119d129fea05b4f6013017ff1967eec9754c33dbb076be96",
        updatesFrom: ["8.4"],
    },
    {
        release: "8.4.13.1",
        image: "mysql:8.4.13.1@sha256:40cbe63f35f4ebcf8261d4bf3eceabce8a7d0043fef38b36315206a0c91a60ea",
    },
];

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
                value: mysqlVersions[0].image,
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
    versions: mysqlVersions,
    reservation: { cpu: 500, memory: 512 },
    templates: [getMysqlAppTemplate()],
};
