import { type TrafficSettings, visitorLimit } from "@/shared/model/traffic-protection.model";

export type AccessSettings = TrafficSettings & { protection: string };

export const accessSelect = {
    protection: true,
    rateLimit: true,
    rateLimitAverage: true,
    rateLimitPeriod: true,
    rateLimitBurst: true,
    rateLimitConcurrent: true,
    allowedAddresses: true,
    securityHeaders: true,
} as const;

type AccessChange = { action: string; summary: string; details: Record<string, unknown> };

const PROTECTIONS: Record<string, string> = { NONE: "off", PASSWORD: "a password", TEAM: "team login" };

function rateLimitText(settings: AccessSettings) {
    const limit = visitorLimit(settings);
    if (!limit) return "off";
    const mode = settings.rateLimit === "CUSTOM" ? "custom" : settings.rateLimit.toLowerCase();
    const open = limit.concurrent ? `, ${limit.concurrent} open at once` : "";
    return `${mode}: ${limit.average} a ${limit.period.toLowerCase()} per visitor, bursts of ${limit.burst}${open}`;
}

export function accessChanges(name: string, before: AccessSettings, after: AccessSettings): AccessChange[] {
    const changes: AccessChange[] = [];
    if (before.protection !== after.protection)
        changes.push({
            action: "app.protection.change",
            summary: `Set ${name}'s protection to ${PROTECTIONS[after.protection] ?? after.protection}`,
            details: { from: before.protection, to: after.protection },
        });
    const [rateBefore, rateAfter] = [rateLimitText(before), rateLimitText(after)];
    if (rateBefore !== rateAfter)
        changes.push({
            action: "app.traffic.rate-limit",
            summary: `Set ${name}'s rate limit to ${rateAfter}`,
            details: { from: rateBefore, to: rateAfter },
        });
    if (before.allowedAddresses.join() !== after.allowedAddresses.join())
        changes.push({
            action: "app.traffic.allowed-addresses",
            summary: after.allowedAddresses.length
                ? `Let only ${after.allowedAddresses.join(", ")} reach ${name}`
                : `Let anyone reach ${name}`,
            details: { from: before.allowedAddresses, to: after.allowedAddresses },
        });
    if (before.securityHeaders !== after.securityHeaders)
        changes.push({
            action: "app.traffic.security-headers",
            summary: `Turned ${after.securityHeaders ? "on" : "off"} security headers for ${name}`,
            details: { to: after.securityHeaders },
        });
    return changes;
}
