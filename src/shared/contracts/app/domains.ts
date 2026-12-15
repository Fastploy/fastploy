import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { appDomainEditZodModel, appDomainStatusZodModel } from "@/shared/model/app-domain.model";
import { domainCreateZodModel, domainStatusZodModel } from "@/shared/model/domain.model";

const appDomainRowZodModel = z.object({
    id: z.string(),
    address: z.string(),
    status: z.string(),
    statusMessage: z.string().nullable(),
    app: z.object({ id: z.string(), name: z.string(), projectId: z.string(), environmentId: z.string() }),
});
export type AppDomainRow = z.infer<typeof appDomainRowZodModel>;

const dnsAnswerZodModel = z.object({ type: z.enum(["A", "AAAA", "CNAME"]), value: z.string() });

const dnsRecordZodModel = z.object({
    purpose: z.enum(["CERTIFICATE", "TRAFFIC"]),
    type: z.enum(["A", "CNAME"]),
    name: z.string(),
    value: z.string(),
    state: z.enum(["FOUND", "PROXIED", "MISSING", "MISMATCH", "PROPAGATING"]),
    found: z.array(dnsAnswerZodModel).optional(),
});

const cloudflareOfferZodModel = z.enum(["connect", "add"]).nullable();

const domainRowZodModel = z.object({
    id: z.string(),
    name: z.string(),
    status: z.string(),
    statusMessage: z.string().nullable(),
    /** Serve every subdomain: the Compute `*.<name>` points at, null while it is off. */
    computeId: z.string().nullable(),
    records: z.array(dnsRecordZodModel),
    /** The records are then empty. */
    dnsError: z.string().nullable(),
    /** The page reads them after the list. */
    checking: z.boolean().optional(),
    /**
     * `retrying` when the last sync failed once for a reason that usually passes; `refused` while Cloudflare refuses
     * the connection, so Fastploy can't change the records until it is reconnected; `sslWritable` when its grant may
     * set the zone's SSL/TLS mode.
     */
    cloudflare: z
        .object({
            proxied: z.boolean(),
            sslMode: z.string().nullable(),
            retrying: z.boolean(),
            refused: z.boolean(),
            sslWritable: z.boolean(),
        })
        .nullable(),
    appDomains: z.array(appDomainRowZodModel),
});
export type DomainRow = z.infer<typeof domainRowZodModel>;

/** Fastploy runs its DNS, so it is read-only here. */
const builtInDomainRowZodModel = z.object({
    computeId: z.string(),
    name: z.string(),
    appDomains: z.array(appDomainRowZodModel),
});
export type BuiltInDomainRow = z.infer<typeof builtInDomainRowZodModel>;

const domainsKey = () => ["app", "domains"] as const;
const domainParams = z.object({ domainId: z.string() });
const appParams = z.object({ appId: z.string() });
const appDomainParams = z.object({ appId: z.string(), appDomainId: z.string() });
const domainAdmin = { kind: "resource", resource: "domain", param: "domainId", level: "write" } as const;
const appDomainWrite = { kind: "resource", resource: "appDomain", param: "appDomainId", level: "write" } as const;
const hostnamesOfApp = ({ params }: { params?: Record<string, unknown> }) => [
    keys.prefix({ surface: "app", path: "/apps/:appId" }, { appId: params?.appId }),
    domainsKey(),
];

export const domainContracts = {
    listDomains: defineContract({
        surface: "app",
        method: "GET",
        path: "/domains",
        summary:
            "The Organization's Domains as stored, the built-in domains with their App domains, the Computes, and how Cloudflare is offered",
        response: z.object({
            domains: z.array(domainRowZodModel),
            builtIn: z.array(builtInDomainRowZodModel),
            computes: z.array(z.object({ id: z.string(), name: z.string() })),
            /** Nothing on a platform without Cloudflare. */
            offerCloudflare: cloudflareOfferZodModel,
        }),
        access: { kind: "organization", role: "admin" },
    }),
    checkDomains: defineContract({
        surface: "app",
        method: "GET",
        path: "/domains/checked",
        summary: "The Domains with their DNS records and Cloudflare SSL mode read, which takes up to a second",
        response: z.array(domainRowZodModel),
        access: { kind: "organization", role: "admin" },
    }),
    addDomain: defineContract({
        surface: "app",
        method: "POST",
        path: "/domains",
        summary: "Add a Domain by its name",
        body: domainCreateZodModel,
        response: z.object({ domainId: z.string(), managed: z.boolean() }),
        access: { kind: "organization", role: "admin" },
        invalidates: () => [domainsKey()],
        activity: {
            action: "domain.add",
            target: (_input, output) => ({
                type: "domain",
                id: (output as { domainId?: string } | undefined)?.domainId ?? "",
            }),
            summary: (input) => `Added the Domain ${(input.body as { name?: string } | undefined)?.name ?? ""}`,
        },
    }),
    verifyDomain: defineContract({
        surface: "app",
        method: "POST",
        path: "/domains/:domainId/verify",
        summary: "Check a Domain's DNS again, and its App domains once it is verified",
        params: domainParams,
        response: z.object({ status: domainStatusZodModel, name: z.string(), statusMessage: z.string().nullable() }),
        access: domainAdmin,
        invalidates: () => [domainsKey()],
    }),
    listCloudflareZones: defineContract({
        surface: "app",
        method: "GET",
        path: "/domains/cloudflare-zones",
        summary:
            "The zones of the Organization's Cloudflare accounts, each marked when it is added already, another Organization manages it, or adding it replaces an _acme-challenge record; and the connections Cloudflare refused",
        response: z.object({
            zones: z.array(
                z.object({
                    name: z.string(),
                    account: z.string(),
                    added: z.boolean(),
                    note: z.enum(["OTHER_ORGANIZATION", "REPLACES_CHALLENGE"]).nullable(),
                }),
            ),
            refused: z.array(z.object({ accounts: z.array(z.string()), message: z.string(), reconnect: z.boolean() })),
        }),
        access: { kind: "organization", role: "admin" },
    }),
    addCloudflareZones: defineContract({
        surface: "app",
        method: "POST",
        path: "/domains/cloudflare-zones",
        summary: "Add zones of the Organization's Cloudflare accounts as Domains, which writes their records at once",
        body: z.object({ names: z.array(z.string().min(1).max(253)).min(1).max(100) }),
        response: z.object({
            added: z.number().int(),
            failed: z.array(z.object({ name: z.string(), message: z.string() })),
        }),
        access: { kind: "organization", role: "admin" },
        invalidates: () => [domainsKey()],
        activity: {
            action: "domain.add",
            target: () => ({ type: "domain", id: "" }),
            summary: (_input, output) =>
                `Added ${(output as { added?: number } | undefined)?.added ?? 0} Domains from Cloudflare`,
        },
    }),
    setEverySubdomain: defineContract({
        surface: "app",
        method: "POST",
        path: "/domains/:domainId/every-subdomain",
        summary: "Serve every subdomain of a Domain from a Compute, or with none only the hostnames Apps use",
        params: domainParams,
        body: z.object({ computeId: z.string().nullable() }),
        response: z.object({ message: z.string() }),
        access: domainAdmin,
        invalidates: () => [domainsKey()],
    }),
    removeDomain: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/domains/:domainId",
        summary: "Delete a Domain",
        params: domainParams,
        response: z.undefined(),
        access: domainAdmin,
        destructive: true,
        invalidates: () => [domainsKey()],
        activity: {
            action: "domain.delete",
            target: (input) => ({ type: "domain", id: input.params?.domainId ?? "" }),
            summary: (input) => `Deleted the Domain ${input.params?.domainId ?? ""}`,
        },
    }),
    getAppDomainOptions: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/domains/options",
        summary: "What Add custom domain suggests: the Organization's Domains, and a name for the App below them",
        params: appParams,
        response: z.object({
            appSubdomain: z.string(),
            domains: z.array(z.object({ id: z.string(), name: z.string(), status: domainStatusZodModel })),
        }),
        access: { kind: "resource", resource: "app", param: "appId", level: "write" },
    }),
    getAppDomainSetup: defineContract({
        surface: "app",
        method: "GET",
        path: "/apps/:appId/domains/:appDomainId/setup",
        summary:
            "What an App domain still needs: who writes its DNS records, the records to add by hand with what DNS shows, and its status",
        params: appDomainParams,
        response: z.object({
            hostname: z.string(),
            /** The Domain it is below; null for a generated domain. */
            domainName: z.string().nullable(),
            status: appDomainStatusZodModel,
            statusMessage: z.string().nullable(),
            provider: z.enum(["GENERATED", "MANAGED", "CLOUDFLARE", "OTHER"]),
            /** Set when the domain's nameservers are Cloudflare's: connect it, or add the account that holds it. */
            offerCloudflare: cloudflareOfferZodModel,
            askAdminForCloudflare: z.boolean(),
            records: z.array(dnsRecordZodModel),
        }),
        access: { ...appDomainWrite, level: "read" },
    }),
    saveAppDomain: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/domains",
        summary:
            "Add a custom domain to an App, adding the Domain it is below when an admin asks and it is not added yet, or change one of the App's domains when the body names it",
        params: appParams,
        body: appDomainEditZodModel.extend({ id: z.string().nullish() }),
        response: z.object({ appDomainId: z.string(), status: appDomainStatusZodModel }),
        access: { kind: "resource", resource: "app", param: "appId", level: "write" },
        invalidates: hostnamesOfApp,
    }),
    generateAppDomain: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/domains/generate",
        summary: "Generate domain: give an App without one a domain below its Compute's domain, on its first TCP port",
        params: appParams,
        response: z.object({ appDomainId: z.string(), status: appDomainStatusZodModel }),
        access: { kind: "resource", resource: "app", param: "appId", level: "write" },
        invalidates: hostnamesOfApp,
    }),
    deleteAppDomain: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/apps/:appId/domains/:appDomainId",
        summary: "Remove a domain from an App",
        params: appDomainParams,
        response: z.undefined(),
        access: appDomainWrite,
        destructive: true,
        invalidates: hostnamesOfApp,
        activity: {
            action: "appDomain.delete",
            target: (input) => ({ type: "appDomain", id: input.params?.appDomainId ?? "" }),
            summary: (input) => `Removed the domain ${input.params?.appDomainId ?? ""}`,
        },
    }),
    setAppDomainCloudflareProxied: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/domains/:appDomainId/cloudflare-proxied",
        summary:
            "Send an App domain on a Cloudflare-connected Domain through Cloudflare's proxy, or straight to the Servers",
        params: appDomainParams,
        body: z.object({ proxied: z.boolean() }),
        response: z.undefined(),
        access: appDomainWrite,
        invalidates: hostnamesOfApp,
    }),
    checkAppDomain: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/domains/:appDomainId/check",
        summary:
            "Check an App domain again now, its Domain's certificate record first while the Domain is not verified",
        params: appDomainParams,
        response: z.object({ status: appDomainStatusZodModel, message: z.string() }),
        access: { ...appDomainWrite, level: "read" },
        invalidates: hostnamesOfApp,
    }),
    signInToRoute: defineContract({
        surface: "app",
        method: "POST",
        path: "/route-auth/sign-in",
        summary:
            "Team login: a hand-off back to a team-protected domain for someone who may see its App, in any of their Organizations",
        body: z.object({ appId: z.string(), return: z.string() }),
        response: z.object({ redirect: z.string() }),
        // The App may belong to another of the person's Organizations; the service checks that membership.
        access: { kind: "signedIn", withoutOrganization: true },
    }),
};
