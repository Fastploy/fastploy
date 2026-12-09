import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { databaseTemplateInfoZodModel } from "@/shared/model/database-template-info.model";
import {
    connectionPoolingZodModel,
    postgresExtensionNameZodModel,
    postgresUpgradeStatusZodModel,
} from "@/shared/model/postgres-database.model";
import { postgresMajorZodModel } from "@/shared/postgres/postgres-catalog";
import { appParams, writeApp } from "../app-resource";
import { projectsKey } from "./projects";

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
    getPostgresUpgrade: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/database/upgrade",
        summary:
            "A PostgreSQL database's version, the version it can upgrade to in place, its latest upgrade and whether Undo is possible",
        params: appParams,
        response: postgresUpgradeStatusZodModel,
        access: { kind: "resource", resource: "app", param: "appId", level: "read" },
    }),
    upgradePostgres: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/database/upgrade",
        summary:
            "Upgrade a PostgreSQL database to the next major version in place: it stops, is saved for Undo, upgraded and deployed again",
        params: appParams,
        body: z.object({ major: postgresMajorZodModel }),
        response: z.undefined(),
        access: writeApp,
        // The database stops for the upgrade.
        destructive: true,
        activity: {
            action: "app.postgres.upgrade",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: (input) =>
                `Upgraded to PostgreSQL ${String((input.body as { major?: number } | undefined)?.major ?? "")}`,
        },
        invalidates: appChanged,
    }),
    undoPostgresUpgrade: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/database/upgrade/undo",
        summary:
            "Undo a PostgreSQL database's last upgrade: its data as saved before it, on the version it had; later writes are lost",
        params: appParams,
        response: z.undefined(),
        access: writeApp,
        destructive: true,
        activity: {
            action: "app.postgres.upgradeUndo",
            target: (input) => ({ type: "app", id: input.params?.appId ?? "" }),
            summary: () => "Undid the PostgreSQL upgrade",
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
