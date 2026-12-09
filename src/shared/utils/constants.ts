export const Constants = {
    /** The Image storage setting's value for Fastploy's storage, the default. */
    FASTPLOY_REGISTRY_LOCATION: "fastploy-storage",
    DEFAULT_INBOUND_TRAFFIC_APPS: "ALLOW_ALL",
    DEFAULT_OUTBOUND_TRAFFIC_APPS: "ALLOW_ALL",
    DEFAULT_INBOUND_TRAFFIC_DATABASES: "ENVIRONMENT_ONLY",
    DEFAULT_OUTBOUND_TRAFFIC_DATABASES: "DENY_ALL",
    DEFAULT_HEALTH_CHECK_PERIOD_SECONDS: 15,
    DEFAULT_HEALTH_CHECK_TIMEOUT_SECONDS: 10,
    DEFAULT_HEALTH_CHECK_FAILURE_THRESHOLD: 3,
    /**
     * The Volume a database template starts with, in MB. MongoDB filled 500 MB with its own diagnostic data in two
     * weeks and stopped starting; journals, binary logs and AOF rewrites need room beside the data too. PostgreSQL
     * keeps more, for the WAL it retains for replicas and backups.
     */
    DEFAULT_DATABASE_VOLUME_MB: 2048,
    BUILD_SERVER_AUTOMATIC_VALUE: "automatic",
    BUILD_AUTO_SERVER_VALUE: "__auto__",
};
