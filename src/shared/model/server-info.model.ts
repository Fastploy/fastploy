import * as z from "zod";

const serverRoleZodModel = z.enum(["general", "database", "build", "ingress"]);
export type ServerRole = z.infer<typeof serverRoleZodModel>;

/** What each Server role means to a user; the values are what `ComputeNode.roles` holds. */
const serverRoleLabels: Record<ServerRole, string> = {
    general: "Apps",
    database: "Databases",
    build: "Builds",
    ingress: "Web traffic",
};

/** Builds never with Apps or Databases, as a Build Server runs neither; Web traffic with any of them or alone. */
export const serverRolesZodModel = z
    .array(serverRoleZodModel)
    .min(1, "Choose at least one role.")
    .max(serverRoleZodModel.options.length)
    .refine((roles) => new Set(roles).size === roles.length, "Choose each role once.")
    .refine((roles) => !(roles.includes("build") && runsWorkloads(roles)), "A Build Server runs no Apps or databases.");

export const DEFAULT_SERVER_ROLES: ServerRole[] = ["general", "database", "ingress"];

/** Whether it runs Apps, databases or both. */
export function runsWorkloads(roles: readonly string[]) {
    return roles.includes("general") || roles.includes("database");
}

/** A Database Server: databases have it to themselves, so Automatic sends new ones there first. */
export function isDatabaseServer(roles: readonly string[]) {
    return roles.includes("database") && !roles.includes("general");
}

/** A Server's roles in the order the dashboard names them, from `ComputeNode.roles`; unknown values are left out. */
export function serverRolesOf(roles: readonly string[]): ServerRole[] {
    return serverRoleZodModel.options.filter((role) => roles.includes(role));
}

/** "Apps · Web traffic", or "No role". */
export function serverRolesLabel(roles: readonly ServerRole[]) {
    return roles.length === 0 ? "No role" : roles.map((role) => serverRoleLabels[role]).join(" · ");
}

function runsWords(roles: readonly ServerRole[]) {
    if (isDatabaseServer(roles)) return "Runs databases and no Apps";
    if (roles.includes("general"))
        return roles.includes("database") ? "Runs Apps and databases" : "Runs Apps and no databases";
    return roles.includes("build") ? "Runs builds and no Apps" : "Runs no Apps";
}

export function serverRolesDescription(roles: readonly ServerRole[]) {
    const runs = runsWords(roles);
    return roles.includes("ingress")
        ? `${runs}, and serves the Compute's domains on ports 80 and 443.`
        : `${runs}, and serves no web traffic.`;
}

/** Every set of roles a Server can take, as the dashboard offers them, the default first. */
export const SERVER_ROLE_CHOICES: readonly ServerRole[][] = [
    ["general", "database", "ingress"],
    ["general", "database"],
    ["general", "ingress"],
    ["general"],
    ["database"],
    ["database", "ingress"],
    ["build", "ingress"],
    ["build"],
    ["ingress"],
];

/** A Server of a Compute as its page shows it: its row, its latest hello's facts and its latest heartbeat. */
export const serverInfoZodModel = z.object({
    name: z.string(),
    /** Its Agent holds a session, or its heartbeat is recent. */
    connected: z.boolean(),
    /** The failure detector declared it lost: its Apps moved to other Servers until it is back. */
    lost: z.boolean(),
    /** Lost, offline for 5 minutes, or its removal stopped: it may be forgotten (`serverForgettable`). */
    forgettable: z.boolean(),
    /** "ubuntu 26.04", null before its first hello. */
    os: z.string().nullable(),
    architecture: z.string().nullable(),
    cpuMillis: z.number().nullable(),
    memoryBytes: z.number().nullable(),
    /** The address its Compute's DNS lists it at, or the one Cloudflare saw at enrollment. */
    ip: z.string().nullable(),
    kernelVersion: z.string().nullable(),
    containerdVersion: z.string().nullable(),
    /** Whether Fastploy's containerd answered at the latest heartbeat; null before one. */
    runtimeHealthy: z.boolean().nullable(),
    memoryOk: z.boolean(),
    diskOk: z.boolean(),
    pidOk: z.boolean(),
    /** False while Fastploy knows that the firewall isn't protecting it. */
    firewallOk: z.boolean(),
    schedulable: z.boolean(),
    roles: z.array(serverRoleZodModel),
});

export type ServerInfoModel = z.infer<typeof serverInfoZodModel>;
