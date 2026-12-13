import { defaultPostgresMajor } from "@/shared/postgres/postgres-catalog";
import { Constants } from "@/shared/utils/constants";
import type { AppTemplateContentModel, AppTemplateModel } from "../../model/app-template.model";

/**
 * Stands for the release's base image of the chosen major (FP_POSTGRES_IMAGES), which the control plane puts in its
 * place when it creates the App (AppTemplateUtils.mapTemplateInputValuesToApp) and before every deploy.
 */
export const postgresTemplateImage =
    "ghcr.io/fastploy/postgres:18.6@sha256:6475799dc206c69349098b2f4fb614f98847d5bbbbfbb779d0f5426c94d8360e";

export function getPostgresAppTemplate(config?: {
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
                value: postgresTemplateImage,
                isEnvVar: false,
                randomGeneratedIfEmpty: false,
            },
            {
                // 18 or 19 (src/shared/postgres/postgres-catalog.ts); the database keeps it, on its newest patch.
                key: "postgresMajor",
                label: "PostgreSQL version",
                value: defaultPostgresMajor(),
                isEnvVar: false,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "POSTGRES_DB",
                label: "Database Name",
                value: config?.dbName || "postgresdb",
                isEnvVar: true,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "POSTGRES_USER",
                label: "Database User",
                value: config?.dbUsername || "postgresuser",
                isEnvVar: true,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "POSTGRES_PASSWORD",
                label: "Database Password",
                value: config?.dbPassword || "",
                isEnvVar: true,
                randomGeneratedIfEmpty: true,
            },
        ],
        appModel: {
            name: config?.appName || "PostgreSQL",
            appType: "POSTGRES",
            sourceType: "CONTAINER",
            containerImageSource: "",
            postgresMajor: defaultPostgresMajor(),
            replicas: 1,
            inboundTraffic: Constants.DEFAULT_INBOUND_TRAFFIC_DATABASES,
            outboundTraffic: Constants.DEFAULT_OUTBOUND_TRAFFIC_DATABASES,
            variables: {
                PGDATA: "/var/lib/fp-postgres/data",
            },
            containerArgs:
                '["-c","hba_file=/etc/fastploy/pg_hba.conf","-c","wal_level=replica","-c","summarize_wal=on","-c","max_wal_senders=10","-c","max_replication_slots=10","-c","wal_keep_size=512MB","-c","max_slot_wal_keep_size=2048MB"]',
            securityContextRunAsUser: 70,
            securityContextRunAsGroup: 70,
            securityContextFsGroup: 70,
            healthCheckPeriodSeconds: Constants.DEFAULT_HEALTH_CHECK_PERIOD_SECONDS,
            healthCheckTimeoutSeconds: 5,
            healthCheckFailureThreshold: Constants.DEFAULT_HEALTH_CHECK_FAILURE_THRESHOLD,
        },
        appVolumes: [
            {
                // More than DEFAULT_DATABASE_VOLUME_MB: the WAL kept for replicas and backups alone may reach 2 GB.
                size: 10 * 1_024,
                containerMountPath: "/var/lib/fp-postgres",
                shareWithOtherApps: false,
            },
        ],
        appFileMounts: [
            {
                containerMountPath: "/etc/fastploy/pg_hba.conf",
                content: `local all all trust
host all all 0.0.0.0/0 scram-sha-256
host all all ::/0 scram-sha-256
local replication all trust
host replication all 0.0.0.0/0 scram-sha-256
host replication all ::/0 scram-sha-256
`,
            },
        ],
        appPorts: [
            {
                port: 5432,
            },
        ],
    };
}

export const postgreAppTemplate: AppTemplateModel = {
    name: "PostgreSQL",
    description: "Relational SQL database with pgvector, PostGIS and more",
    iconName: "postgres.svg",
    reservation: { cpu: 500, memory: 512 },
    // The WAL kept for replicas and backups alone may reach 2.5 GB (wal_keep_size and max_slot_wal_keep_size above).
    minimumVolumeSize: 4 * 1_024,
    templates: [getPostgresAppTemplate()],
};
