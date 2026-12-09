/**
 * The one sample world every reference screen shows: Northwind, a small team running a shop on three Servers in
 * Frankfurt. Fixed data, so the screens read the same on every visit and in their screenshots (now is
 * 24 Nov 2026, 10:00 UTC).
 */

export type AppState = "running" | "deploying" | "failed" | "stopped";

type FleetApp = { name: string; state: AppState };

export type ProjectRow = {
    id: string;
    name: string;
    environments: { name: string; apps: FleetApp[] }[];
};

export const ORGANIZATION = { name: "Northwind", owner: "Maya Chen", initials: "MC" };

export const PROJECTS: ProjectRow[] = [
    {
        id: "storefront",
        name: "Storefront",
        environments: [
            {
                name: "Production",
                apps: [
                    { name: "web", state: "running" },
                    { name: "api", state: "running" },
                    { name: "worker", state: "running" },
                    { name: "postgres", state: "running" },
                    { name: "redis", state: "running" },
                ],
            },
            {
                name: "Staging",
                apps: [
                    { name: "web", state: "deploying" },
                    { name: "api", state: "running" },
                    { name: "postgres", state: "running" },
                ],
            },
        ],
    },
    {
        id: "billing",
        name: "Billing",
        environments: [
            {
                name: "Production",
                apps: [
                    { name: "billing-api", state: "running" },
                    { name: "invoices", state: "running" },
                    { name: "postgres", state: "running" },
                ],
            },
        ],
    },
    {
        id: "docs",
        name: "Docs site",
        environments: [{ name: "Production", apps: [{ name: "docs", state: "running" }] }],
    },
];

export type DeploymentState = "deploying" | "deployed" | "failed" | "replaced" | "cancelled" | "queued";

export type DeploymentRow = {
    id: string;
    app: string;
    project: string;
    environment: string;
    state: DeploymentState;
    title: string;
    source: string;
    trigger: string;
    started: string;
    ago: string;
    duration?: string;
    failure?: { step: string; reason: string };
    day: "Today" | "Yesterday";
};

export const DEPLOYMENTS: DeploymentRow[] = [
    {
        id: "d1",
        app: "web",
        project: "Storefront",
        environment: "Staging",
        state: "deploying",
        title: "Show delivery dates on the cart",
        source: "a41f9c2",
        trigger: "Push to staging by Jonas Weber",
        started: "09:58 UTC",
        ago: "2 min ago",
        duration: "1:42",
        day: "Today",
    },
    {
        id: "d2",
        app: "worker",
        project: "Storefront",
        environment: "Production",
        state: "failed",
        title: "Retry failed webhooks with backoff",
        source: "7c2e0d1",
        trigger: "Push to main by Maya Chen",
        started: "09:31 UTC",
        ago: "29 min ago",
        duration: "2m 10s",
        failure: { step: "Deploy", reason: "The new version exited with code 1: STRIPE_WEBHOOK_SECRET is not set." },
        day: "Today",
    },
    {
        id: "d3",
        app: "api",
        project: "Storefront",
        environment: "Production",
        state: "deployed",
        title: "Cache product availability for 30 s",
        source: "7c2e0d1",
        trigger: "Push to main by Maya Chen",
        started: "09:31 UTC",
        ago: "29 min ago",
        duration: "1m 48s",
        day: "Today",
    },
    {
        id: "d4",
        app: "web",
        project: "Storefront",
        environment: "Production",
        state: "deployed",
        title: "Cache product availability for 30 s",
        source: "7c2e0d1",
        trigger: "Push to main by Maya Chen",
        started: "09:31 UTC",
        ago: "29 min ago",
        duration: "2m 31s",
        day: "Today",
    },
    {
        id: "d5",
        app: "billing-api",
        project: "Billing",
        environment: "Production",
        state: "deployed",
        title: "ghcr.io/northwind/billing-api:2.14.0",
        source: "sha256:4be1",
        trigger: "Deploy hook",
        started: "07:12 UTC",
        ago: "3 hours ago",
        duration: "38s",
        day: "Today",
    },
    {
        id: "d6",
        app: "worker",
        project: "Storefront",
        environment: "Production",
        state: "replaced",
        title: "Send order emails in batches",
        source: "e19ab44",
        trigger: "Push to main by Jonas Weber",
        started: "16:05 UTC",
        ago: "yesterday",
        duration: "1m 55s",
        day: "Yesterday",
    },
    {
        id: "d7",
        app: "docs",
        project: "Docs site",
        environment: "Production",
        state: "cancelled",
        title: "Rewrite the returns page",
        source: "0b77d3e",
        trigger: "Redeploy by Maya Chen",
        started: "11:40 UTC",
        ago: "yesterday",
        day: "Yesterday",
    },
];

export type ServerRow = {
    name: string;
    roles: string[];
    path: "Direct" | "Through fra-1" | "Relayed";
    cpu: number;
    memory: number;
    disk: number;
    state: "online" | "offline";
    address: string;
    size: string;
};

export const SERVERS: ServerRow[] = [
    {
        name: "fra-1",
        roles: ["Control", "Apps", "Web traffic"],
        path: "Direct",
        cpu: 38,
        memory: 61,
        disk: 44,
        state: "online",
        address: "49.12.80.14",
        size: "8 vCPU · 16 GB",
    },
    {
        name: "fra-2",
        roles: ["Control", "Apps", "Web traffic"],
        path: "Direct",
        cpu: 22,
        memory: 48,
        disk: 41,
        state: "online",
        address: "49.12.80.15",
        size: "8 vCPU · 16 GB",
    },
    {
        name: "fra-3",
        roles: ["Control", "Apps"],
        path: "Direct",
        cpu: 64,
        memory: 72,
        disk: 52,
        state: "online",
        address: "49.12.80.16",
        size: "8 vCPU · 16 GB",
    },
    {
        name: "fra-4",
        roles: ["Apps"],
        path: "Through fra-1",
        cpu: 9,
        memory: 18,
        disk: 63,
        state: "online",
        address: "10.0.0.9",
        size: "4 vCPU · 8 GB",
    },
];

export const REFUSED_CANDIDATE = {
    name: "fra-4",
    reason: "it is reached through fra-1, and Control Servers need a direct path to each other.",
};

export type ServiceNode = {
    name: string;
    kind: string;
    state: AppState;
    domain?: string;
    lastDeploy: string;
    /** Its newest deploy failed; the previous version keeps running. */
    deployFailed?: boolean;
    column: number;
    row: number;
};

/** The Storefront's Production canvas: domains, then the Apps they reach, then what those call. */
export const CANVAS: ServiceNode[] = [
    {
        name: "web",
        kind: "Next.js · GitHub",
        state: "running",
        domain: "shop.northwind.co",
        lastDeploy: "29 min ago",
        column: 1,
        row: 0,
    },
    {
        name: "api",
        kind: "Dockerfile · GitHub",
        state: "running",
        domain: "api.northwind.co",
        lastDeploy: "29 min ago",
        column: 1,
        row: 1,
    },
    {
        name: "worker",
        kind: "Dockerfile · GitHub",
        state: "running",
        lastDeploy: "New deploy failed 29 min ago",
        deployFailed: true,
        column: 1,
        row: 2,
    },
    { name: "postgres", kind: "PostgreSQL 18", state: "running", lastDeploy: "6 days ago", column: 2, row: 0.5 },
    { name: "redis", kind: "Redis 8", state: "running", lastDeploy: "6 days ago", column: 2, row: 1.75 },
];

/** Who calls whom, as the Apps' variables reference each other: configured connections, not measured traffic. */
export const CONNECTIONS: [string, string][] = [
    ["api", "postgres"],
    ["api", "redis"],
    ["worker", "postgres"],
    ["worker", "redis"],
];
