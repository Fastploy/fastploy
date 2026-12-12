import * as z from "zod";

const serverRoleZodModel = z.enum(["general", "build", "ingress"]);
export type ServerRole = z.infer<typeof serverRoleZodModel>;

/** What each Server role means to a user; the values are what `ComputeNode.roles` holds. */
const serverRoleLabels: Record<ServerRole, string> = {
    general: "Apps",
    build: "Builds",
    ingress: "Web traffic",
};

/** Apps or Builds, never both, as a Build Server never runs Apps; Web traffic with either or alone. */
export const serverRolesZodModel = z
    .array(serverRoleZodModel)
    .min(1, "Choose at least one role.")
    .max(3)
    .refine((roles) => new Set(roles).size === roles.length, "Choose each role once.")
    .refine(
        (roles) => !(roles.includes("general") && roles.includes("build")),
        "A Server runs Apps or Builds, not both.",
    );

export const DEFAULT_SERVER_ROLES: ServerRole[] = ["general", "ingress"];

/** A Server's roles in the order the dashboard names them, from `ComputeNode.roles`; unknown values are left out. */
export function serverRolesOf(roles: readonly string[]): ServerRole[] {
    return serverRoleZodModel.options.filter((role) => roles.includes(role));
}

/** "Apps · Web traffic", or "No role". */
export function serverRolesLabel(roles: readonly ServerRole[]) {
    return roles.length === 0 ? "No role" : roles.map((role) => serverRoleLabels[role]).join(" · ");
}

export function serverRolesDescription(roles: readonly ServerRole[]) {
    const runs = roles.includes("general")
        ? "Runs Apps"
        : roles.includes("build")
          ? "Runs builds and no Apps"
          : "Runs no Apps";
    return roles.includes("ingress")
        ? `${runs}, and serves the Compute's domains on ports 80 and 443.`
        : `${runs}, and serves no web traffic.`;
}

/** Every set of roles a Server can take, as the dashboard offers them, the default first. */
export const SERVER_ROLE_CHOICES: readonly ServerRole[][] = [
    ["general", "ingress"],
    ["general"],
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
