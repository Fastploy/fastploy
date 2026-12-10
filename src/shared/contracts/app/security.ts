import * as z from "zod";
import { serverInstallStateZodModel } from "@/shared/agent-protocol/v1/enroll";
import { type ActivitySpec, defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { firewallRuleFormZodModel, lockdownZodModel } from "@/shared/model/compute-lockdown.model";
import { securityActivityZodModel } from "@/shared/model/security-activity.model";
import { removeSshKeyZodModel } from "@/shared/model/server-access.model";
import { signInZodModel } from "@/shared/model/server-security-report.model";
import { openServerTerminalZodModel } from "@/shared/model/server-terminal.model";
import { blockedAddressFormZodModel, blockedCountriesZodModel } from "@/shared/model/traffic-blocking.model";

const severity = z.enum(["critical", "high", "medium", "low"]);
const securityState = z.enum(["PROTECTED", "NEEDS_ATTENTION", "AT_RISK"]);
const isoDate = z.string().nullable();
const named = z.object({ id: z.string(), name: z.string() });

const serverSecurityView = z.object({
    nodeId: z.string(),
    name: z.string(),
    publicIpv4: z.string().nullable(),
    status: z.enum(["NOT_INSTALLED", "WAITING", "UPDATE_AGENT", "REPORTED"]),
    install: serverInstallStateZodModel.nullable(),
    receivedAt: isoDate,
    scannedAt: isoDate,
    openTcpPorts: z.array(z.number()).nullable(),
    ssh: z.enum(["OFF", "KEYS_ONLY", "PASSWORDS", "PASSWORDS_KEPT"]).nullable(),
    checking: z.boolean(),
    score: z.number(),
    state: securityState,
    findings: z.array(
        z.object({ id: z.string(), severity, title: z.string(), detail: z.string(), remedy: z.string() }),
    ),
    summary: z
        .object({
            os: z.string(),
            kernel: z.string(),
            uptimeSeconds: z.number(),
            securityUpdates: z.number(),
            otherUpdates: z.number(),
            automaticUpdates: z.boolean(),
            restartRequired: z.boolean(),
            sshActive: z.boolean(),
            sshPasswordLogin: z.boolean(),
            firewall: z.boolean(),
            openTcpPorts: z.array(z.object({ port: z.number(), purpose: z.string().nullable() })),
            publicListeners: z.array(
                z.object({ protocol: z.enum(["tcp", "udp"]), port: z.number(), processes: z.array(z.string()) }),
            ),
        })
        .nullable(),
});

const lockdownView = z.object({
    lockdown: lockdownZodModel,
    servers: z.array(
        z.object({
            nodeId: z.string(),
            name: z.string(),
            status: z.enum(["APPLIED", "APPLYING", "FAILED", "UPDATE_AGENT"]),
            at: isoDate,
            error: z.string().nullable(),
            sshPasswordKept: z.boolean(),
        }),
    ),
    rules: z.array(
        z.object({
            id: z.string(),
            locked: z.boolean(),
            label: z.string(),
            protocols: z.string(),
            ports: z.string(),
            source: z.string().nullable(),
            nodeId: z.string().nullable(),
            serverName: z.string().nullable(),
            expiresAt: isoDate,
        }),
    ),
    serverOptions: z.array(named),
});

const terminalView = z.object({
    enabled: z.boolean(),
    servers: z.array(named),
    sessions: z.array(
        z.object({
            id: z.string(),
            serverName: z.string(),
            userEmail: z.string(),
            reason: z.string(),
            state: z.enum(["PENDING", "ACTIVE", "ENDED"]),
            endReason: z.string().nullable(),
            createdAt: z.string(),
            startedAt: isoDate,
            endedAt: isoDate,
            hasRecording: z.boolean(),
            recordingTruncated: z.boolean(),
        }),
    ),
});

const accessView = z.object({
    servers: z.array(
        z.object({
            nodeId: z.string(),
            name: z.string(),
            status: z.enum(["REPORTED", "WAITING", "UPDATE_AGENT"]),
            signIns: z.array(signInZodModel),
            signInGap: z.string().nullable(),
            malformedKeyLines: z.number(),
            keysTruncated: z.boolean(),
        }),
    ),
    keys: z.array(
        z.object({
            fingerprint: z.string(),
            type: z.string(),
            comments: z.array(z.string()),
            uses: z.array(
                z.object({
                    account: z.string(),
                    file: z.string(),
                    from: z.string(),
                    command: z.string(),
                    nodeId: z.string(),
                    serverName: z.string(),
                }),
            ),
        }),
    ),
    removals: z.array(
        z.object({
            id: z.string(),
            serverName: z.string(),
            account: z.string(),
            fingerprint: z.string(),
            state: z.enum(["PENDING", "SUCCEEDED", "FAILED", "EXPIRED"]),
            error: z.string().nullable(),
            requestedByEmail: z.string(),
            createdAt: z.string(),
        }),
    ),
});

const countries = z.array(z.string());

const trafficBlockingView = z.object({
    lockdownOff: z.boolean(),
    countries,
    addresses: z.array(
        z.object({
            id: z.string(),
            address: z.string(),
            note: z.string(),
            expiresAt: isoDate,
        }),
    ),
    cloudflareOnly: z.boolean(),
    cloudflareOnlyImpact: z.object({
        generatedDomains: z.array(z.string()),
        unproxiedHostnames: z.array(z.string()),
        environmentPreviews: z.number(),
    }),
    countryDataMonth: z.string().nullable(),
    outdatedServers: z.array(z.string()),
    activity: z.object({
        days: z.number(),
        countries: z.array(z.object({ country: z.string(), packets: z.number() })),
        addressPackets: z.number(),
    }),
    viewer: z.object({ address: z.string().nullable(), country: z.string().nullable(), addressBlocked: z.boolean() }),
});

const computeParams = z.object({ computeId: z.string() });
/** 404 for anyone else. */
const computeAdmin = { kind: "resource", resource: "compute", param: "computeId", level: "write" } as const;
const computeRead = { ...computeAdmin, level: "read" } as const;
const securityOfCompute = ({ params }: { params?: Record<string, unknown> }) => [
    keys.prefix({ surface: "app", path: "/computes/:computeId" }, { computeId: params?.computeId }),
];

/** Summarised from the request's own fields, never its 2FA code. */
const onCompute = (action: string, summary: (body: Record<string, unknown>) => string): ActivitySpec => ({
    action,
    target: (input) => ({ type: "compute", id: input.params?.computeId ?? "" }),
    summary: (input) => summary((input.body ?? {}) as Record<string, unknown>),
});

export const securityContracts = {
    getComputeSecurity: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes/:computeId/security",
        summary: "A Compute's security: the summary and findings, the lockdown and firewall, the terminal and access",
        params: computeParams,
        response: z.object({
            security: z.object({
                servers: z.array(serverSecurityView),
                score: z.number().nullable(),
                state: securityState.nullable(),
                counts: z.record(severity, z.number()),
            }),
            lockdown: lockdownView,
            terminal: terminalView,
            access: accessView,
        }),
        access: computeRead,
    }),
    listComputeSecurityActivity: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes/:computeId/security-activity",
        summary: "The Compute's Security activity history, newest first, without the details scripts read",
        params: computeParams,
        response: z.array(securityActivityZodModel.omit({ details: true })),
        access: computeRead,
    }),
    getTrafficBlocking: defineContract({
        surface: "app",
        method: "GET",
        path: "/computes/:computeId/traffic-blocking",
        summary: "Blocked countries and addresses, Cloudflare only, the blocked attempts, and where the viewer stands",
        params: computeParams,
        response: trafficBlockingView,
        access: computeRead,
    }),
    getMyAddress: defineContract({
        surface: "app",
        method: "GET",
        path: "/me/address",
        summary: "The address this browser connects to Fastploy from, for a firewall rule",
        response: z.object({ address: z.string() }),
        access: { kind: "organization", role: "admin" },
    }),
    requestSecurityCheck: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/security/check",
        summary: "Ask every Server for a fresh security report and scan its public address again",
        params: computeParams,
        response: z.undefined(),
        access: computeAdmin,
        invalidates: securityOfCompute,
    }),
    saveLockdown: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/lockdown",
        summary: "Set the lockdown of every Server",
        params: computeParams,
        body: z.object({ lockdown: lockdownZodModel }),
        response: z.undefined(),
        access: computeAdmin,
        invalidates: securityOfCompute,
    }),
    reapplyLockdown: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/lockdown/reapply",
        summary: "Apply the lockdown and firewall to every Server again",
        params: computeParams,
        response: z.undefined(),
        access: computeAdmin,
        invalidates: securityOfCompute,
    }),
    addFirewallRule: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/firewall-rules",
        summary: "Open a port to anyone or to some addresses",
        params: computeParams,
        body: firewallRuleFormZodModel,
        response: z.undefined(),
        access: computeAdmin,
        invalidates: securityOfCompute,
    }),
    removeFirewallRule: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/firewall-rules/remove",
        summary: "Close a port a firewall rule opened; the rule is looked up within the Compute",
        params: computeParams,
        body: z.object({ ruleId: z.string().min(1) }),
        response: z.undefined(),
        access: computeAdmin,
        destructive: true,
        activity: onCompute("firewallRule.remove", (body) => `Closed the port of firewall rule ${String(body.ruleId)}`),
        invalidates: securityOfCompute,
    }),
    saveBlockedCountries: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/blocked-countries",
        summary: "Block visitors from these countries on every Server",
        params: computeParams,
        body: z.object({ countries: blockedCountriesZodModel }),
        response: z.undefined(),
        access: computeAdmin,
        invalidates: securityOfCompute,
    }),
    addBlockedAddress: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/blocked-addresses",
        summary: "Block an address or range on every Server",
        params: computeParams,
        body: blockedAddressFormZodModel,
        response: z.undefined(),
        access: computeAdmin,
        invalidates: securityOfCompute,
    }),
    removeBlockedAddress: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/blocked-addresses/remove",
        summary: "Let a blocked address in again; the address is looked up within the Compute",
        params: computeParams,
        body: z.object({ addressId: z.string().min(1) }),
        response: z.undefined(),
        access: computeAdmin,
        invalidates: securityOfCompute,
    }),
    saveCloudflareOnly: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/cloudflare-only",
        summary: "Accept web traffic only through Cloudflare's proxy, or from everyone again",
        params: computeParams,
        body: z.object({ enabled: z.boolean(), confirmed: z.boolean() }),
        response: z.undefined(),
        access: computeAdmin,
        destructive: true,
        activity: onCompute("cloudflareOnly.set", (body) =>
            body.enabled ? "Accepted web traffic only through Cloudflare" : "Accepted web traffic from everyone again",
        ),
        invalidates: securityOfCompute,
    }),
    openServerTerminal: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/terminal",
        summary: "Open a recorded root shell on one of the Compute's Servers, with a reason and a two-factor code",
        params: computeParams,
        body: openServerTerminalZodModel.extend({ serverId: z.string().min(1) }),
        response: z.object({ sessionId: z.string() }),
        access: computeAdmin,
        destructive: true,
        activity: onCompute(
            "serverTerminal.open",
            (body) => `Opened a terminal on Server ${String(body.serverId)}: ${String(body.reason)}`,
        ),
        invalidates: securityOfCompute,
    }),
    setServerTerminalEnabled: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/terminal-enabled",
        summary: "Allow or refuse the Server terminal on the Compute",
        params: computeParams,
        body: z.object({ enabled: z.boolean() }),
        response: z.undefined(),
        access: computeAdmin,
        invalidates: securityOfCompute,
    }),
    getServerTerminalRecording: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/terminal-sessions/recording",
        summary: "A terminal session's recording as asciicast text; a POST, since it must never be cached",
        params: computeParams,
        body: z.object({ sessionId: z.string().min(1) }),
        response: z.object({ recording: z.string() }),
        access: computeAdmin,
    }),
    removeSshKey: defineContract({
        surface: "app",
        method: "POST",
        path: "/computes/:computeId/ssh-keys/remove",
        summary: "Ask a Server to remove one SSH key from one account, with the account typed again and a 2FA code",
        params: computeParams,
        body: removeSshKeyZodModel,
        response: z.undefined(),
        access: computeAdmin,
        destructive: true,
        activity: onCompute(
            "sshKey.remove",
            (body) => `Asked to remove SSH key ${String(body.fingerprint)} from ${String(body.account)}`,
        ),
        invalidates: securityOfCompute,
    }),
};
