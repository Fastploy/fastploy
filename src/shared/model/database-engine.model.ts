const DATABASE_ENGINE_LABELS: Record<string, string> = {
    POSTGRES: "PostgreSQL",
    MYSQL: "MySQL",
    MARIADB: "MariaDB",
    MONGODB: "MongoDB",
    CLICKHOUSE: "ClickHouse",
    REDIS: "Redis",
};

/** A database App's engine as people write it, such as "PostgreSQL": the one name every screen, CLI and error uses. */
export function databaseEngineLabel(appType: string): string {
    return DATABASE_ENGINE_LABELS[appType] ?? appType;
}
