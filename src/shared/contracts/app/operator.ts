import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { operatorMaintenanceViewZodModel } from "@/shared/model/maintenance.model";

/** Every route is `platform`: operators reach every Organization. */
const reader = { kind: "platform", level: "reader" } as const;

const statusCount = z.object({ status: z.string(), count: z.number().int() });

const auditEvent = z.object({
    id: z.string(),
    action: z.string(),
    actorEmail: z.string().nullable(),
    actorRole: z.string().nullable(),
    outcome: z.string(),
    targetType: z.string(),
    targetId: z.string().nullable(),
    reason: z.string().nullable(),
    ipAddress: z.string().nullable(),
    createdAt: z.date(),
});

const organizationRow = z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    platformStatus: z.string(),
    suspendedReason: z.string().nullable(),
    createdAt: z.date(),
    members: z.number().int(),
    computes: z.number().int(),
    projects: z.number().int(),
});

const userRow = z.object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    role: z.string(),
    banned: z.boolean(),
    emailVerified: z.boolean(),
    twoFactorEnabled: z.boolean().nullable(),
    deletedAt: z.date().nullable(),
    createdAt: z.date(),
    memberships: z.number().int(),
    sessions: z.number().int(),
});

const userDetail = z.object({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    emailVerified: z.boolean(),
    twoFactorEnabled: z.boolean().nullable(),
    role: z.string(),
    banned: z.boolean(),
    deletedAt: z.date().nullable(),
    createdAt: z.date(),
    accounts: z.array(z.object({ id: z.string(), providerId: z.string() })),
    sessions: z.array(
        z.object({
            id: z.string(),
            updatedAt: z.date(),
            expiresAt: z.date(),
            ipAddress: z.string().nullable(),
            userAgent: z.string().nullable(),
        }),
    ),
    members: z.array(
        z.object({
            id: z.string(),
            role: z.string(),
            organization: z.object({ id: z.string(), name: z.string(), slug: z.string(), platformStatus: z.string() }),
        }),
    ),
});

const organizationDetail = z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    platformStatus: z.string(),
    suspendedAt: z.date().nullable(),
    suspendedReason: z.string().nullable(),
    createdAt: z.date(),
    counts: z.object({
        members: z.number().int(),
        compute: z.number().int(),
        projects: z.number().int(),
        environments: z.number().int(),
        restApiKeys: z.number().int(),
    }),
    members: z.array(
        z.object({
            id: z.string(),
            role: z.string(),
            createdAt: z.date(),
            user: z.object({
                id: z.string(),
                name: z.string(),
                email: z.string(),
                sessions: z.number().int(),
            }),
        }),
    ),
});

const computeRow = z.object({
    id: z.string(),
    name: z.string(),
    organizationName: z.string(),
    status: z.string(),
    nodes: z.number().int(),
    environments: z.number().int(),
    agentLastSeenAt: z.date().nullable(),
    createdAt: z.date(),
});

const operationRow = z.object({
    id: z.string(),
    kind: z.string(),
    resource: z.string(),
    /** On hover, for support work. */
    resourceId: z.string(),
    organization: z.string(),
    status: z.string(),
    /** So a failed row can be acted on without reading the Compute's logs. */
    errorMessage: z.string().nullable(),
    trigger: z.string(),
    createdAt: z.date(),
});

const upstreamRelease = z.object({
    tag: z.string(),
    publishedAt: z.string(),
    url: z.string(),
    notes: z.string().optional(),
    security: z.boolean(),
});

const dependencyBase = {
    id: z.string(),
    name: z.string(),
    group: z.enum(["Server runtime", "Builds and registry", "Databases", "Control plane"]),
    purpose: z.string(),
    pinnedIn: z.string(),
    releasesPage: z.string(),
    current: z.string(),
};

const dependency = z.union([
    z.object({
        ...dependencyBase,
        checkedAt: z.string(),
        update: z.enum(["CURRENT", "PATCH", "MINOR", "MAJOR"]),
        newer: z.array(upstreamRelease),
        agentPrompt: z.string().nullable(),
    }),
    z.object({ ...dependencyBase, error: z.string() }),
]);

export const operatorContracts = {
    getOperatorOverview: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/overview",
        summary: "The console's Overview: platform counts, Compute by status and recent operator activity",
        response: z.object({
            counts: z.object({
                organizations: z.number().int(),
                users: z.number().int(),
                computes: z.number().int(),
                apps: z.number().int(),
                projects: z.number().int(),
                activeSessions: z.number().int(),
                suspendedOrganizations: z.number().int(),
                bannedUsers: z.number().int(),
                activeServers: z.number().int(),
            }),
            computeStatus: z.array(statusCount),
            recentAudit: z.array(auditEvent),
        }),
        access: reader,
    }),
    listOperatorOrganizations: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/organizations",
        summary: "Every Organization, newest first",
        response: z.array(organizationRow),
        access: reader,
    }),
    getOperatorOrganization: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/organizations/:organizationId",
        summary: "One Organization with its members and what it owns",
        params: z.object({ organizationId: z.string() }),
        response: organizationDetail,
        access: reader,
    }),
    listOperatorUsers: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/users",
        summary: "Every account that is not deleted, newest first",
        response: z.array(userRow),
        access: reader,
    }),
    getOperatorUser: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/users/:userId",
        summary: "One account: its sign-in methods, active sessions and Organizations",
        params: z.object({ userId: z.string() }),
        response: userDetail,
        access: reader,
    }),
    listOperatorComputes: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/computes",
        summary: "Every Compute, newest first",
        response: z.array(computeRow),
        access: reader,
    }),
    listOperatorOperations: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/operations",
        summary: "One page of Deployments, backups, restores and Stack actions, newest first",
        /** The `nextCursor` of the page before; the newest page without it. */
        query: z.object({ before: z.string().max(2_000).optional() }),
        response: z.object({ rows: z.array(operationRow), nextCursor: z.string().nullable() }),
        access: reader,
    }),
    listOperatorAudit: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/audit",
        summary: "The newest 500 events of the operator audit log",
        response: z.array(auditEvent),
        access: reader,
    }),
    getOperatorHealth: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/health",
        summary: "The control plane's health: database, configuration, worker and Compute",
        response: z.object({
            database: z.object({ status: z.string(), latencyMs: z.number() }),
            config: z.array(z.object({ key: z.string(), configured: z.boolean() })),
            computeHealth: z.array(statusCount),
            worker: z
                .object({ beatAt: z.date(), gatewayUnreachableSince: z.date().nullable(), gatewayDown: z.boolean() })
                .nullable(),
            generatedAt: z.date(),
        }),
        access: reader,
    }),
    getOperatorTeam: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/team",
        summary: "The platform team and its newest 100 invitations",
        response: z.object({
            members: z.array(
                z.object({
                    id: z.string(),
                    email: z.string(),
                    name: z.string(),
                    role: z.string(),
                    twoFactorEnabled: z.boolean().nullable(),
                    banned: z.boolean(),
                    createdAt: z.date(),
                    sessions: z.number().int(),
                }),
            ),
            invitations: z.array(
                z.object({
                    id: z.string(),
                    email: z.string(),
                    role: z.string(),
                    createdAt: z.date(),
                    expiresAt: z.date(),
                    acceptedAt: z.date().nullable(),
                    revokedAt: z.date().nullable(),
                }),
            ),
        }),
        access: reader,
    }),
    getOperatorMaintenance: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/maintenance",
        summary: "Fastploy OS updates of the fleet, and the Organizations the cleanup tasks choose from",
        response: z.object({
            updates: operatorMaintenanceViewZodModel,
            organizations: z.array(z.object({ id: z.string(), name: z.string() })),
        }),
        access: reader,
    }),
    listOperatorDependencies: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/dependencies",
        summary: "Every dependency Fastploy ships, its pinned version and the newer releases upstream",
        response: z.array(dependency),
        access: reader,
    }),
    getOperatorSettings: defineContract({
        surface: "app",
        method: "GET",
        path: "/operator/settings",
        summary: "The platform settings: whether the OpenAPI description is published",
        response: z.object({ openApiEnabled: z.boolean() }),
        access: reader,
    }),
    getPlatformClaim: defineContract({
        surface: "app",
        method: "GET",
        path: "/platform/bootstrap",
        summary: "Whether this Fastploy's first platform owner has claimed it",
        response: z.object({ claimed: z.boolean() }),
        access: { kind: "signedIn", withoutOrganization: true },
    }),
};
