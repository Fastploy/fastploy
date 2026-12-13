import { Constants } from "@/shared/utils/constants";
import type { AppTemplateContentModel, AppTemplateModel } from "../../model/app-template.model";

/**
 * Logs to the console, where Fastploy shows them, instead of files that fill the container, and lets Backups
 * read the passwords in dictionary definitions, so a restored dictionary still signs in.
 *
 * Keeps query_log and error_log for 7 days and turns off the other system log tables. An idle server writes
 * them every few seconds: about 15 GB a day to disk, written again for every copy of the Volume, and
 * 440 MB of memory instead of 120 MB. Fastploy's own logs and metrics already cover what they record.
 */
const clickhouseServerConfiguration = `<clickhouse>
    <logger>
        <level>information</level>
        <console>1</console>
        <log remove="remove"/>
        <errorlog remove="remove"/>
    </logger>
    <display_secrets_in_show_and_select>1</display_secrets_in_show_and_select>
${["query_log", "error_log"].map((table) => `    <${table}><ttl>event_date + INTERVAL 7 DAY DELETE</ttl></${table}>`).join("\n")}
${[
    "trace_log",
    "text_log",
    "metric_log",
    "asynchronous_metric_log",
    "query_metric_log",
    "part_log",
    "processors_profile_log",
    "query_thread_log",
    "query_views_log",
    "opentelemetry_span_log",
    "background_schedule_pool_log",
    "asynchronous_insert_log",
]
    .map((table) => `    <${table} remove="1"/>`)
    .join("\n")}
</clickhouse>
`;

/**
 * ClickHouse drops an HTTP response or request that pauses for 30 seconds, and only its default profile can
 * change that. A backup pauses while the runner uploads a part of it, which takes longer on a slow link.
 */
const clickhouseProfileConfiguration = `<clickhouse>
    <profiles>
        <default>
            <http_send_timeout>3600</http_send_timeout>
            <http_receive_timeout>3600</http_receive_timeout>
        </default>
    </profiles>
</clickhouse>
`;

/** The configuration above names system tables of this series; an older one would need its own. */
const clickhouseVersions = [
    {
        release: "26.8.34.13",
        image: "clickhouse/clickhouse-server:26.8.34.13@sha256:8b28eb09479c36c4533eec7a6268917d04ba3a6fd90e3f4205f70e761b6d7779",
    },
];

/**
 * The App uses the `default` database, which every ClickHouse server creates itself. Naming another in
 * CLICKHOUSE_DB makes the image run a temporary server on first start to create it, and when that start failed,
 * which happened about once in twenty on busy Servers, the restart skipped it and left the database missing.
 */
function getClickhouseAppTemplate(): AppTemplateContentModel {
    return {
        inputSettings: [
            {
                key: "containerImageSource",
                label: "Container Image",
                value: clickhouseVersions[0].image,
                isEnvVar: false,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "CLICKHOUSE_USER",
                label: "Username",
                value: "clickhouseuser",
                isEnvVar: true,
                randomGeneratedIfEmpty: false,
            },
            {
                key: "CLICKHOUSE_PASSWORD",
                label: "Password",
                value: "",
                isEnvVar: true,
                randomGeneratedIfEmpty: true,
            },
        ],
        appModel: {
            name: "ClickHouse",
            appType: "CLICKHOUSE",
            sourceType: "CONTAINER",
            containerImageSource: "",
            inboundTraffic: Constants.DEFAULT_INBOUND_TRAFFIC_DATABASES,
            outboundTraffic: Constants.DEFAULT_OUTBOUND_TRAFFIC_DATABASES,
            healthCheckFailureThreshold: Constants.DEFAULT_HEALTH_CHECK_FAILURE_THRESHOLD,
            replicas: 1,
            // Lets the user create users and grants with SQL, such as a read-only user for a dashboard.
            variables: { CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT: "1" },
            healthCheckPeriodSeconds: 15,
            healthCheckTimeoutSeconds: 5,
        },
        appVolumes: [
            {
                size: Constants.DEFAULT_DATABASE_VOLUME_MB,
                containerMountPath: "/var/lib/clickhouse",
                shareWithOtherApps: false,
            },
        ],
        appFileMounts: [
            {
                containerMountPath: "/etc/clickhouse-server/config.d/fastploy.xml",
                content: clickhouseServerConfiguration,
            },
            {
                containerMountPath: "/etc/clickhouse-server/users.d/fastploy.xml",
                content: clickhouseProfileConfiguration,
            },
        ],
        // HTTP first: it is DATABASE_URL's port and the one most ClickHouse clients use. 9000 is the native protocol.
        appPorts: [{ port: 8123 }, { port: 9000 }],
    };
}

export const clickhouseAppTemplate: AppTemplateModel = {
    name: "ClickHouse",
    description: "Column-oriented database for analytics",
    iconName: "clickhouse.svg",
    versions: clickhouseVersions,
    // A query's working memory comes on top of the server's own 120 MB.
    reservation: { cpu: 500, memory: 1_024 },
    templates: [getClickhouseAppTemplate()],
};
