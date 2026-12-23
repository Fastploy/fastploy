import * as z from "zod";
import { stringToNumber } from "@/shared/utils/zod.utils";
import { PRIVATE_NETWORK_PORT } from "../utils/private-network.utils";
import { PUBLIC_POOLED_PORT, SHARED_PUBLIC_PORTS } from "./public-database.model";

/**
 * Fastploy assigns one at random from 10000 to 65535, or the user asks for one from 1024 to 65535 other than Fastploy's
 * own.
 */
const PUBLIC_PORT_MIN = 1024;
export const PUBLIC_PORT_MAX = 65_535;
export const ASSIGNED_PORT_MIN = 10_000;
/** SSH, the Servers' resolver, web traffic, the mesh, and the shared public database ports. */
export const RESERVED_PUBLIC_PORTS: readonly number[] = [
    22,
    53,
    80,
    443,
    PRIVATE_NETWORK_PORT,
    ...Object.values(SHARED_PUBLIC_PORTS),
    PUBLIC_POOLED_PORT,
].toSorted((a, b) => a - b);

const PUBLIC_PORT_MESSAGE = `Public port must be between ${PUBLIC_PORT_MIN} and ${PUBLIC_PORT_MAX}.`;
const reservedPortMessage = (port: number) =>
    `Public port ${port} is one of Fastploy's own (${RESERVED_PUBLIC_PORTS.join(", ")}). Choose another, or leave it empty for a free one.`;

const inPortRange = (value: number) => value >= 1 && value <= 65_535;
const APP_PORT_MESSAGE = "App port must be between 1 and 65535.";

export function publicPortProblem(port: number): string | undefined {
    if (RESERVED_PUBLIC_PORTS.includes(port)) return reservedPortMessage(port);
    if (!Number.isInteger(port) || port < PUBLIC_PORT_MIN || port > PUBLIC_PORT_MAX) return PUBLIC_PORT_MESSAGE;
    return undefined;
}

const requestedPort = <T extends number | undefined>(value: T, context: z.RefinementCtx) => {
    const problem = value === undefined ? undefined : publicPortProblem(value);
    if (problem) context.addIssue({ code: "custom", message: problem });
};

/** The dashboard's form: an empty public port asks for a free one. */
export const appPublicPortEditZodModel = z.object({
    port: stringToNumber.refine(inPortRange, { message: APP_PORT_MESSAGE }),
    publicPort: z
        .union([z.string(), z.number(), z.null(), z.undefined()])
        .transform((value) => (value === "" || value === null || value === undefined ? undefined : Number(value)))
        .superRefine(requestedPort),
    protocol: z.enum(["TCP", "UDP"]).default("TCP"),
    keepClientAddress: z.boolean().default(false),
});

export type PublicPortEditModel = z.infer<typeof appPublicPortEditZodModel>;

/** The same rules for an exposure the REST API writes, which sends numbers; without publicPort it gets a free one. */
export const appPublicPortWriteShape = {
    port: z.number().int().refine(inPortRange, { message: APP_PORT_MESSAGE }),
    publicPort: z.number().int().optional().superRefine(requestedPort),
    protocol: z
        .string()
        // Stored as text, as the App models read it back.
        .refine((value) => ["TCP", "UDP"].includes(value), { message: "Protocol must be TCP or UDP." })
        .default("TCP"),
    keepClientAddress: z.boolean().default(false),
};

/** An exposure of the public port being saved, by another App or the same one. */
type HeldPort = { appId: string; protocol: string };

/**
 * Why an App cannot publish `port` over `protocol`, given the other exposures of that number on its Compute. One App
 * owns a number on its Compute, for TCP and UDP both.
 */
export function publicPortConflict(
    saving: { appId: string; port: number; protocol: string },
    held: HeldPort[],
): string | undefined {
    const { appId, port, protocol } = saving;
    const others = held.filter((exposure) => exposure.appId !== appId);
    if (others.some((exposure) => exposure.protocol === protocol))
        return `Public port ${port}/${protocol} is already in use by another App. Choose another, or leave it empty for a free one.`;
    if (others.length)
        return `Public port ${port} is already in use by another App over ${others[0].protocol}. A public port belongs to one App, which may publish it over TCP and UDP both.`;
    if (held.some((exposure) => exposure.protocol === protocol))
        return `This App already publishes ${port}/${protocol}.`;
    return undefined;
}

/**
 * A free public port for a new exposure: at random from 10000 to 65535, outside Fastploy's own and every number the
 * Compute holds (`taken`), over either protocol. Undefined when none is left. `random` returns [0, 1).
 */
export function assignPublicPort(taken: Iterable<number>, random: () => number = Math.random): number | undefined {
    const held = new Set([...taken, ...RESERVED_PUBLIC_PORTS]);
    const span = PUBLIC_PORT_MAX - ASSIGNED_PORT_MIN + 1;
    // Probes from a random start, so a crowded Compute still finds the last free numbers in one pass.
    const start = Math.floor(random() * span);
    for (let offset = 0; offset < span; offset++) {
        const port = ASSIGNED_PORT_MIN + ((start + offset) % span);
        if (!held.has(port)) return port;
    }
    return undefined;
}
