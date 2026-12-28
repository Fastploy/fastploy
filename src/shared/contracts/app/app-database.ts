import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { databaseTemplateInfoZodModel } from "@/shared/model/database-template-info.model";
import { databaseUpgradeStatusZodModel } from "@/shared/model/database-upgrade.model";
import { connectionPoolingZodModel, postgresExtensionNameZodModel } from "@/shared/model/postgres-database.model";
import { appParams, writeApp } from "../app-resource";
import { databaseServersZodModel, projectsKey } from "./projects";

const appChanged = ({ params }: { params?: Record<string, string> }) => [["app", "apps", params?.appId], projectsKey()];
const extensionsChanged = ({ params }: { params?: Record<string, string> }) => [
    ["app", "apps", params?.appId, "database", "extensions"],
];

const postgresExtension = z.object({
    name: z.string(),
    defaultVersion: z.string(),
    installedVersion: z.string().optional(),
    schema: z.string().optional(),
    comment: z.string(),
    /** Turning it on restarts the database once, to preload it. */
    restarts: z.boolean().optional(),
    /** Before the first deploy: whether the database starts with it. */
    planned: z.boolean().optional(),
    /** Chosen before the first deploy, and not created since. */
    waiting: z.boolean().optional(),
    /** Why the last try to create it failed; the next one is a minute later. */
    problem: z.string().optional(),
});

export const appDatabaseContracts = {
    getDatabaseCredentials: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/database/credentials",
        summary:
            "A database's user, password and connection URLs, pooled and public where it has them; a POST, as it answers secrets",
        params: appParams,
        response: databaseTemplateInfoZodModel.extend({
            pooled: z.object({ transaction: z.string(), session: z.string() }).optional(),
            public: z
                .object({
                    hostname: z.string(),
                    port: z.number(),
                    pooledPort: z.number().optional(),
                    urls: z.object({ direct: z.string(), pooled: z.string().optional() }),
                })
                .optional(),
        }),
        // The password and URLs come from the App's variables, so only people who can change it get them.
        access: writeApp,
    }),
    getDatabaseServer: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/database/server",
        summary:
            "The Server a database is on and the Volume that moves it, or the Servers to choose from before it has one",
        params: appParams,
        response: z.object({
            server: z.object({ id: z.string(), name: z.string() }).nullable(),
            /** Null until its Volume is made on a Server. */
            volumeId: z.string().nullable(),
            moving: z.boolean(),
            /** Null for Automatic. */
            chosenServerId: z.string().nullable(),
            /** Null once it is on a Server. */
            choices: databaseServersZodModel.nullable(),
        }),
        access: { kind: "resource", resource: "app", param: "appId", level: "read" },
    }),
    chooseDatabaseServer: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/database/server",
        summary: "Choose the Server a database's first deploy makes it on, or null for Automatic",
        params: appParams,
        body: z.object({ serverId: z.string().min(1).nullable() }),
        response: z.undefined(),
        access: writeApp,
        invalidates: appChanged,
    }),
    saveConnectionPooling: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/database/pooling",
        summary: "Save a PostgreSQL database's pool settings and apply them to PgBouncer at once",
        params: appParams,
        body: connectionPoolingZodModel,
        response: z.undefined(),
        access: writeApp,
        invalidates: appChanged,
    }),
    setPublicAccess: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/database/public-access",
        summary:
            "Open a database to clients outside Fastploy over TLS, or close it; MySQL and MariaDB deploy again to serve the certificate",
        params: appParams,
        body: z.object({ enabled: z.boolean() }),
        response: z.undefined(),
        access: writeApp,
        destructive: true,
        activity: {
            action: "app.publicAccess.set",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: (input) =>
                (input.body as { enabled?: boolean } | undefined)?.enabled
                    ? "Turned on public access"
                    : "Turned off public access",
        },
        invalidates: appChanged,
    }),
    listPostgresExtensions: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/database/extensions",
        summary:
            "The extensions a PostgreSQL database offers or can mount, with those installed and whether turning one on restarts it",
        params: appParams,
        response: z.array(postgresExtension),
        access: { kind: "resource", resource: "app", param: "appId", level: "read" },
    }),
    installPostgresExtension: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/database/extensions",
        summary:
            "Install an extension in a PostgreSQL database, mounting its image first: at once, or with one brief restart for pg_cron and pgaudit",
        params: appParams,
        body: z.object({ name: postgresExtensionNameZodModel }),
        response: z.undefined(),
        access: writeApp,
        invalidates: extensionsChanged,
    }),
    getDatabaseUpgrade: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/database/upgrade",
        summary:
            "A database's version, the version it can move to in place, its latest upgrade and whether Undo is possible",
        params: appParams,
        response: databaseUpgradeStatusZodModel,
        access: { kind: "resource", resource: "app", param: "appId", level: "read" },
    }),
    upgradeDatabase: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/database/upgrade",
        summary:
            "Move a database to the next version in place: it stops, is saved for Undo and starts on that version, or on its own when that fails",
        params: appParams,
        body: z.object({ version: z.string().max(32) }),
        response: z.undefined(),
        access: writeApp,
        // The database stops for the upgrade.
        destructive: true,
        activity: {
            action: "app.database.upgrade",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: (input) =>
                `Started the database's upgrade to ${String((input.body as { version?: string } | undefined)?.version ?? "")}`,
        },
        invalidates: appChanged,
    }),
    undoDatabaseUpgrade: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/database/upgrade/undo",
        summary:
            "Undo a database's last upgrade: its data as saved before it, on the version it had; later writes are lost",
        params: appParams,
        response: z.undefined(),
        access: writeApp,
        destructive: true,
        activity: {
            action: "app.database.upgradeUndo",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: () => "Undid the database's upgrade",
        },
        invalidates: appChanged,
    }),
    removePostgresExtension: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/apps/:appId/database/extensions",
        summary: "Remove an extension from a PostgreSQL database",
        params: appParams,
        query: z.object({ name: postgresExtensionNameZodModel }),
        response: z.undefined(),
        access: writeApp,
        destructive: true,
        activity: {
            action: "app.extension.remove",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: (input) => `Removed the extension ${String(input.query?.name ?? "")}`,
        },
        invalidates: extensionsChanged,
    }),
};
