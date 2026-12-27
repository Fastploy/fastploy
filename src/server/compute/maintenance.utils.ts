import type { MaintenanceComponent, MaintenanceRunState, MaintenanceStepState } from "@prisma/client";
import { isOlder } from "./agent-version.utils";

export type MaintenanceTarget = {
    platformVersion: string;
    agentVersion: string;
    bundleVersion: string;
    bundleSha256: string;
};

export type MaintainedServer = {
    agentVersion: string | null;
    bundleVersion: string | null;
    capabilities: string[];
};

/**
 * A bundle of the same version issued again ships the same programs. Nothing is ever downgraded, and a version that
 * cannot be read is left alone.
 */
export function componentsFor(server: MaintainedServer, target: MaintenanceTarget): MaintenanceComponent[] {
    const components: MaintenanceComponent[] = [];
    if (isOlder(server.agentVersion, target.agentVersion)) components.push("AGENT");
    if (isOlder(server.bundleVersion, target.bundleVersion)) {
        components.push("RUNTIME");
        if (server.capabilities.includes("proxy")) components.push("PROXY");
    }
    return components;
}

/** Read from the Server as it is now: after its runtime, the bundle it installed counts as current. */
export function nextComponent(
    server: MaintainedServer,
    target: MaintenanceTarget,
    current: MaintenanceComponent | null,
): MaintenanceComponent | null {
    if (current === "PROXY") return null;
    if (current === "RUNTIME") return server.capabilities.includes("proxy") ? "PROXY" : null;
    return componentsFor(server, target).find((component) => component !== current) ?? null;
}

export type Canary =
    | { configured: false }
    | {
          configured: true;
          name: string | null;
          ready: boolean;
          behind: boolean;
          run: MaintenanceRunState | null;
      };

/** Without a canary configured the fleet starts at once; with one missing, not ready or failed, nothing starts. */
export function fleetWaitsFor(canary: Canary, version: string): string | null {
    if (!canary.configured || canary.run === "COMPLETED") return null;
    if (canary.name === null) return "The canary Compute in FP_CANARY_COMPUTE_ID does not exist.";
    if (canary.run === "FAILED") return `The canary Compute ${canary.name} failed to update to ${version}.`;
    // A run still going counts, though its last Server already took everything but its proxy.
    if (canary.run !== "RUNNING" && !canary.behind) return null;
    if (!canary.ready) return `The canary Compute ${canary.name} is not ready.`;
    return `The canary Compute ${canary.name} updates to ${version} first.`;
}

const HOUR_MS = 60 * 60_000;
const RETRY_AFTER_MS = [HOUR_MS / 2, 2 * HOUR_MS, 12 * HOUR_MS];

/** Soon at first, as a Server that was busy or away is often back, then once a day until a newer version replaces it. */
export const retryAfterMs = (attempts: number) => RETRY_AFTER_MS[attempts - 1] ?? 24 * HOUR_MS;

export const PHASE_LIMITS_MS = {
    PENDING: 60 * 60_000,
    DRAINING: 15 * 60_000,
    UPDATING: 30 * 60_000,
} as const satisfies Partial<Record<MaintenanceStepState, number>>;

const COMPONENT_WORDS: Record<MaintenanceComponent, string> = {
    AGENT: "its Agent",
    RUNTIME: "its runtime",
    PROXY: "its proxy",
};

export function phaseTimeout(
    state: keyof typeof PHASE_LIMITS_MS,
    component: MaintenanceComponent | null,
    waiting?: string,
): string {
    const minutes = PHASE_LIMITS_MS[state] / 60_000;
    const timeout = {
        PENDING: `The Server was not ready to update within ${minutes} minutes.`,
        DRAINING: `The Server's Apps did not move to other Servers within ${minutes} minutes.`,
        UPDATING: `The Server did not update ${COMPONENT_WORDS[component ?? "AGENT"]} within ${minutes} minutes.`,
    }[state];
    return waiting ? `${timeout} ${waiting}` : timeout;
}
