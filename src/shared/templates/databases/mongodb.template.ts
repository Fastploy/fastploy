import { Constants } from "@/shared/utils/constants";
import type { AppTemplateContentModel, AppTemplateModel } from "../../model/app-template.model";

/**
 * 9.0.4 is the first 9.0 that starts on Fastploy OS: it reads Ubuntu's upstream kernel version (SERVER-131779) and
 * accepts kernel 7.0.14 and newer, which no 8.0 release does. arm64 builds skip that check, so prove a newer image on
 * an x86_64 Fastploy Server before offering it. A 7.0 database's data needs 8.0 and its feature compatibility version
 * set before 9.0.
 */
const mongodbVersions = [
    {
        release: "9.0.4",
        image: "mongo:9.0.4@sha256:dc28ed5a9d0fc616903c3f463bb1e53b92b49f441721b91926e87d90bf957ce8",
    },
];

function getMongodbAppTemplate(config?: {
    appName?: string;
    dbName?: string;
    dbUsername?: string;
    dbPassword?: string;
}): AppTemplateContentModel {
    return {
        inputSettings: [
            {
                key: "containerImageSource",
                label: "Container Image",
                value: mongodbVersions[0].image,
                isEnvVar: false,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "MONGO_INITDB_DATABASE",
                label: "Database Name",
                value: config?.dbName || "mongodb",
                isEnvVar: true,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "MONGO_INITDB_ROOT_USERNAME",
                label: "Username",
                value: config?.dbUsername || "mongodbuser",
                isEnvVar: true,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "MONGO_INITDB_ROOT_PASSWORD",
                label: "Password",
                value: config?.dbPassword || "",
                isEnvVar: true,
                randomGeneratedIfEmpty: true,
            },
        ],
        appModel: {
            name: config?.appName || "MongoDB",
            appType: "MONGODB",
            sourceType: "CONTAINER",
            containerImageSource: "",
            inboundTraffic: Constants.DEFAULT_INBOUND_TRAFFIC_DATABASES,
            outboundTraffic: Constants.DEFAULT_OUTBOUND_TRAFFIC_DATABASES,
            healthCheckFailureThreshold: Constants.DEFAULT_HEALTH_CHECK_FAILURE_THRESHOLD,
            replicas: 1,
            variables: {},
            healthCheckPeriodSeconds: 15,
            healthCheckTimeoutSeconds: 5,
        },
        appVolumes: [
            {
                size: Constants.DEFAULT_DATABASE_VOLUME_MB,
                containerMountPath: "/data/db",
                shareWithOtherApps: false,
            },
        ],
        appFileMounts: [],
        appPorts: [
            {
                port: 27017,
            },
        ],
    };
}

export const mongodbAppTemplate: AppTemplateModel = {
    name: "MongoDB",
    description: "Document database",
    iconName: "mongodb.svg",
    versions: mongodbVersions,
    reservation: { cpu: 500, memory: 512 },
    templates: [getMongodbAppTemplate()],
};
