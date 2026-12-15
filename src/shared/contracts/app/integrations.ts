import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { githubInstallation } from "@/shared/contracts/app/projects";
import { CLOUDFLARE_OPTIONAL_SCOPES, type CloudflareOptionalScope } from "@/shared/model/cloudflare.model";

const admin = { kind: "organization", role: "admin" } as const;

const githubInstallationZodModel = githubInstallation.extend({
    connectionStatus: z.enum(["checking", "connected", "suspended", "removed", "unverified"]),
    managementUrl: z.string().optional(),
});

const gitConnectionZodModel = z.object({
    id: z.string(),
    name: z.string(),
    provider: z.string(),
    host: z.string(),
    username: z.string().nullable(),
});

const registryConnectionZodModel = z.object({
    id: z.string(),
    name: z.string(),
    provider: z.string(),
    registryHost: z.string(),
    username: z.string().nullable(),
});

const storageConnectionZodModel = z.object({
    id: z.string(),
    name: z.string(),
    bucketName: z.string(),
    endpoint: z.string(),
    region: z.string(),
    usePathStyle: z.boolean(),
    storageClass: z.string().nullable(),
    /** Fastploy Backups, which Fastploy runs; every other one is a bucket of the Organization's. */
    managed: z.boolean(),
    /** Each credential Fastploy mints through it reaches one folder. */
    roleArn: z.string().nullable(),
});

/** At the latest daily listing. */
const computeStorageUsageZodModel = z.object({
    computeName: z.string(),
    /** Null for Fastploy Backups. */
    storageConnectionId: z.string().nullable(),
    imagesBytes: z.number(),
    walBytes: z.number(),
});

export type GitConnectionView = z.infer<typeof gitConnectionZodModel>;
export type RegistryConnectionView = z.infer<typeof registryConnectionZodModel>;
export type StorageConnectionView = z.infer<typeof storageConnectionZodModel>;
export type ComputeStorageUsageView = z.infer<typeof computeStorageUsageZodModel>;

/** Cloudflare and Zeeli Vault answer on their own, since each asks out. */
const getIntegrations = defineContract({
    surface: "app",
    method: "GET",
    path: "/integrations",
    summary:
        "Settings → Integrations: GitHub, the Git, registry and storage credentials, Fastploy Backups' usage, and what this platform offers",
    response: z.object({
        backupBucket: z.string(),
        cloudflareAvailable: z.boolean(),
        githubConfigured: z.boolean(),
        githubInstallations: z.array(githubInstallationZodModel),
        gitConnections: z.array(gitConnectionZodModel),
        registryConnections: z.array(registryConnectionZodModel),
        storageConnections: z.array(storageConnectionZodModel),
        /** Only when Fastploy Backups is offered. */
        backupsUsage: z.object({ usedBytes: z.number(), allowanceBytes: z.number() }).optional(),
        computeStorage: z.array(computeStorageUsageZodModel),
    }),
    access: admin,
});

const getCloudflare = defineContract({
    surface: "app",
    method: "GET",
    path: "/integrations/cloudflare",
    summary: "The Organization's Cloudflare connections, their accounts and Domains, as Cloudflare answers now",
    response: z.object({
        available: z.boolean(),
        connections: z.array(
            z.object({
                id: z.string(),
                accounts: z.array(z.object({ id: z.string(), name: z.string() })),
                domains: z.array(z.string()),
                connectedBy: z.string().nullable(),
                connectedAt: z.string(),
                problem: z.string().nullable(),
                reconnect: z.boolean(),
                missingScopes: z.array(z.enum(CLOUDFLARE_OPTIONAL_SCOPES as [CloudflareOptionalScope])),
                scopesUnknown: z.boolean(),
            }),
        ),
    }),
    access: admin,
});

const getZeeliVault = defineContract({
    surface: "app",
    method: "GET",
    path: "/integrations/zeeli-vault",
    summary: "The Organization's Zeeli Vault installation, or null before it is connected",
    response: z
        .object({
            vaultOrganizationName: z.string(),
            createdAt: z.date(),
            reach: z.object({ selection: z.enum(["all", "selected"]), projectNames: z.array(z.string()) }).optional(),
            problem: z.string().optional(),
        })
        .nullable(),
    access: admin,
});

const redirect = z.object({ url: z.string() });
/** A path on this dashboard: one slash, so never another origin. */
const dashboardPath = z
    .string()
    .max(500)
    .regex(/^\/(?![/\\])[^\s]*$/, "Enter a path on this dashboard.");

export const integrationContracts = {
    getIntegrations,
    getCloudflare,
    getZeeliVault,
    refreshGitHubInstallations: defineContract({
        surface: "app",
        method: "POST",
        path: "/integrations/github/installations/refresh",
        summary: "Ask GitHub again how each of the Organization's GitHub App installations is",
        response: z.array(githubInstallationZodModel),
        access: admin,
    }),
    removeGitHubInstallation: defineContract({
        surface: "app",
        method: "POST",
        path: "/integrations/github/installations/remove",
        summary: "Disconnect a GitHub App installation from the Organization",
        body: z.object({ id: z.string().min(1).max(128) }),
        response: z.undefined(),
        access: admin,
        destructive: true,
        activity: {
            action: "githubInstallation.remove",
            target: (input) => ({ type: "githubInstallation", id: String((input.body as { id: string }).id) }),
            summary: () => "Disconnected a GitHub account",
        },
        invalidates: () => [keys.prefix(getIntegrations)],
    }),
    startCloudflareConnect: defineContract({
        surface: "app",
        method: "POST",
        path: "/integrations/cloudflare/connect",
        summary:
            "Cloudflare's consent page for this person and Organization, where connecting continues; `returnTo` is the dashboard path to come back to",
        body: z.object({ returnTo: dashboardPath.optional() }),
        response: redirect,
        access: admin,
    }),
    disconnectCloudflare: defineContract({
        surface: "app",
        method: "POST",
        path: "/integrations/cloudflare/disconnect",
        summary: "Disconnect a Cloudflare connection, or with `accountId` one account of it",
        body: z.object({ connectionId: z.string().min(1).max(128), accountId: z.string().min(1).max(128).optional() }),
        response: z.undefined(),
        access: admin,
        destructive: true,
        invalidates: () => [keys.prefix(getCloudflare)],
        activity: {
            action: "cloudflare.disconnect",
            target: (input) => {
                const { connectionId, accountId } = input.body as { connectionId: string; accountId?: string };
                return { type: "cloudflareConnection", id: accountId ? `${connectionId}/${accountId}` : connectionId };
            },
            summary: (input) =>
                (input.body as { accountId?: string }).accountId
                    ? "Disconnected a Cloudflare account"
                    : "Disconnected a Cloudflare login",
        },
    }),
    startZeeliVaultInstall: defineContract({
        surface: "app",
        method: "POST",
        path: "/integrations/zeeli-vault/install",
        summary: "Zeeli Vault's installation page for this person and Organization, where installing continues",
        response: redirect,
        access: admin,
    }),
    disconnectZeeliVaultInstallation: defineContract({
        surface: "app",
        method: "POST",
        path: "/integrations/zeeli-vault/disconnect",
        summary: "Disconnect Zeeli Vault, saying what Vault refused, if anything",
        response: z.object({ vaultError: z.string().optional() }),
        access: admin,
        destructive: true,
        invalidates: () => [keys.prefix(getZeeliVault)],
        activity: {
            action: "zeeliVault.disconnect",
            target: () => ({ type: "zeeliVaultInstallation", id: "zeeli-vault" }),
            summary: () => "Disconnected Zeeli Vault",
        },
    }),
};
