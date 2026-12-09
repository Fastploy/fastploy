import { databaseEngineLabel } from "@/shared/model/database-engine.model";

/**
 * Engines whose clients start with TLS and name the host they want, so the proxy routes them by name on
 * one port each, as Neon does. MySQL and MariaDB send the server's greeting before TLS; nothing can route
 * them by name, so each gets a port of its own.
 */
export const SHARED_PUBLIC_PORTS = { POSTGRES: 5432, REDIS: 6379, MONGODB: 27017 } as const;
export type SharedPortEngine = keyof typeof SHARED_PUBLIC_PORTS;
/** PgBouncer's transaction pool, public on the port Supabase and Neon use for pooled connections. */
export const PUBLIC_POOLED_PORT = 6543;

export const PUBLIC_DATABASE_TYPES = ["POSTGRES", "MYSQL", "MARIADB", "MONGODB", "REDIS"] as const;

export function sharesPublicPort(appType: string): appType is SharedPortEngine {
    return appType in SHARED_PUBLIC_PORTS;
}

/** MySQL and MariaDB serve the Compute's certificate themselves; a proxy cannot terminate their TLS. */
export function servesOwnTls(appType: string): boolean {
    return appType === "MYSQL" || appType === "MARIADB";
}

/** The port a public database answers on: its engine's shared one, or MySQL's and MariaDB's own. */
export function publicPort(app: { appType: string; publicPorts: { publicPort: number }[] }) {
    return sharesPublicPort(app.appType) ? SHARED_PUBLIC_PORTS[app.appType] : app.publicPorts[0]?.publicPort;
}

export type PublicDatabasePort = {
    port: number;
    /** Such as "Public PostgreSQL" or "Public PostgreSQL pooler". */
    label: string;
    /** The databases behind the port, as "db (Production)". */
    databases: string[];
    /** MySQL and MariaDB have a port of their own, which is also an App public port. */
    exposure: boolean;
};

/** Every port the public databases of one Compute open, each once, with the databases behind it. */
export function publicDatabasePorts(
    databases: {
        name: string;
        appType: string;
        connectionPooling: boolean;
        environment: { name: string };
        publicPorts: { publicPort: number }[];
    }[],
): PublicDatabasePort[] {
    const ports = new Map<number, PublicDatabasePort>();
    const add = (port: number | undefined, label: string, database: string, exposure: boolean) => {
        if (port === undefined) return;
        const entry = ports.get(port) ?? { port, label, databases: [], exposure };
        if (!entry.databases.includes(database)) entry.databases.push(database);
        ports.set(port, entry);
    };
    for (const app of databases) {
        const database = `${app.name} (${app.environment.name})`;
        const label = `Public ${databaseEngineLabel(app.appType)}`;
        add(publicPort(app), label, database, !sharesPublicPort(app.appType));
        if (app.appType === "POSTGRES" && app.connectionPooling)
            add(PUBLIC_POOLED_PORT, "Public PostgreSQL pooler", database, false);
    }
    return [...ports.values()].sort((a, b) => a.port - b.port);
}
