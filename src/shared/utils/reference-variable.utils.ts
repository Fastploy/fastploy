/**
 * The name `${{name.VARIABLE}}` references use for an App: its name in lowercase, with a dash for each run of
 * other characters, so "Docmost PostgreSQL" is `docmost-postgresql` and "db" stays `db`. A name with no ASCII
 * letter or digit, such as "日本", would leave nothing, so such an App goes by its ID, such as `app-1a2b3c4d`. Two
 * names can give one reference ("My API" and "my-api"), so the App service refuses a name whose reference another
 * App of the Environment has.
 */
export function referenceName(app: { id: string; name: string }) {
    return asReference(app.name) || asReference(app.id);
}

function asReference(value: string) {
    return value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

/** `${{service.NAME}}`, a value another App of the Environment offers when a Deployment starts. */
export function referenceVariable(service: string, name: string) {
    return `$\{{${service}.${name}}}`;
}

/**
 * What a database offers other Apps besides HOST, in the order a connection reads: Redis its password and URL, the
 * others their user, password, database and URL, and a pooled PostgreSQL database POOLED_URL through PgBouncer.
 */
export function databaseReferenceNames(database: { appType: string; connectionPooling: boolean }): string[] {
    if (database.appType === "REDIS") return ["PORT", "PASSWORD", "URL"];
    const pooled = database.appType === "POSTGRES" && database.connectionPooling ? ["POOLED_URL"] : [];
    return ["PORT", "USER", "PASSWORD", "DATABASE", "DATABASE_URL", ...pooled];
}

/** A template's reference to the App it creates, which gets the App's own name once it exists. */
export const SELF_SERVICE = "self";

/** The variable an App connects to a database by, for each kind that reads its own name; DATABASE_URL otherwise. */
const CONNECTION_VARIABLE: Partial<Record<string, string>> = { REDIS: "REDIS_URL", MONGODB: "MONGODB_URL" };

/**
 * The variable that connects an App to a database of its Environment: the database's reference, under DATABASE_URL
 * (REDIS_URL, MONGODB_URL), or under the database's own prefix, such as CACHE_REDIS_URL, when the App already uses that
 * name. A variable that already holds the reference is the connection, so connecting twice changes nothing.
 */
export function databaseConnection(
    database: { id: string; name: string; appType: string },
    variables: Record<string, string>,
): { name: string; value: string; existing: boolean } {
    const service = referenceName(database);
    const value = referenceVariable(service, database.appType === "REDIS" ? "URL" : "DATABASE_URL");
    const existing = Object.entries(variables).find(([, current]) => current === value)?.[0];
    if (existing) return { name: existing, value, existing: true };
    const preferred = CONNECTION_VARIABLE[database.appType] ?? "DATABASE_URL";
    const name = preferred in variables ? `${service.toUpperCase().replaceAll("-", "_")}_${preferred}` : preferred;
    return { name, value, existing: false };
}
