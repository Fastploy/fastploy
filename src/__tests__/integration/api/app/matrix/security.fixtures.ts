import type { securityContracts } from "@/shared/contracts/app/security";
import type { Fixture, OrganizationIds } from "./matrix.utils";

const KEY = `SHA256:${"a".repeat(43)}`;

export function securityFixtures(ids: OrganizationIds) {
    const compute = { params: { computeId: ids.computeId } };
    return {
        getComputeSecurity: compute,
        listComputeSecurityActivity: compute,
        getTrafficBlocking: compute,
        getMyAddress: {},
        requestSecurityCheck: compute,
        saveLockdown: { ...compute, body: { lockdown: "STANDARD" } },
        reapplyLockdown: compute,
        addFirewallRule: { ...compute, body: { ports: "5432", protocol: "TCP", keepOpen: "HOUR" } },
        removeFirewallRule: { ...compute, body: { ruleId: "rule-1" } },
        saveBlockedCountries: { ...compute, body: { countries: ["DE"] } },
        addBlockedAddress: { ...compute, body: { address: "203.0.113.7", note: "", expiry: "DAY" } },
        removeBlockedAddress: { ...compute, body: { addressId: "address-1" } },
        saveCloudflareOnly: { ...compute, body: { enabled: false, confirmed: true } },
        openServerTerminal: { ...compute, body: { serverId: "node-1", reason: "Check the disk", code: "123456" } },
        setServerTerminalEnabled: { ...compute, body: { enabled: false } },
        getServerTerminalRecording: { ...compute, body: { sessionId: "session-1" } },
        removeSshKey: {
            ...compute,
            body: { nodeId: "node-1", account: "root", fingerprint: KEY, confirmation: "root", code: "123456" },
        },
    } satisfies Record<keyof typeof securityContracts, Fixture>;
}
