const DATABASE_ICON_SOURCES: Readonly<Record<string, string>> = {
    POSTGRES: "/template-icons/postgres.svg",
    MYSQL: "/template-icons/mysql.svg",
    MARIADB: "/template-icons/mariadb.svg",
    MONGODB: "/template-icons/mongodb.svg",
    CLICKHOUSE: "/template-icons/clickhouse.svg",
    REDIS: "https://cdn.simpleicons.org/redis",
};

export function resolveTemplateIconSource(iconSource: string | null | undefined): string | undefined {
    if (!iconSource) {
        return undefined;
    }
    if (iconSource.startsWith("http://") || iconSource.startsWith("https://") || iconSource.startsWith("/")) {
        return iconSource;
    }
    return `/template-icons/${iconSource}`;
}

export function resolveAppIconSource(app: { appType: string; iconSource?: string | null }): string | undefined {
    return DATABASE_ICON_SOURCES[app.appType] ?? resolveTemplateIconSource(app.iconSource);
}
