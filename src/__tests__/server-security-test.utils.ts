import type { Prisma } from "@prisma/client";
import type { ServerSecurityReport } from "@/shared/model/server-security-report.model";
import { HARDENED_SYSCTLS } from "@/shared/utils/server-security-findings.utils";

/** A Ubuntu 26.04 Server's security report with nothing to fix, collected at `collectedAt`. */
export function cleanSecurityReport(collectedAt = new Date("2026-09-25T12:00:00Z")): ServerSecurityReport {
    return {
        schemaVersion: 1,
        collectedAt,
        os: { id: "ubuntu", versionId: "26.04", prettyName: "Ubuntu 26.04.1 LTS", codename: "resolute" },
        kernel: { running: "7.0.0-34-generic", newestInstalled: "7.0.0-34-generic" },
        bootId: "boot-1",
        uptimeSeconds: 3600,
        updates: {
            securityCount: 0,
            otherCount: 0,
            securityPackages: [],
            otherPackages: [],
            listsRefreshedAt: collectedAt,
        },
        automaticUpdates: { installed: true, enabled: true, lastRunAt: collectedAt },
        restartRequired: { required: false, since: null, packages: [] },
        ssh: {
            installed: true,
            active: true,
            passwordAuthentication: "no",
            kbdInteractiveAuthentication: "no",
            permitRootLogin: "prohibit-password",
            permitEmptyPasswords: "no",
            pubkeyAuthentication: "yes",
            ports: [22],
        },
        accounts: {
            extraRootAccounts: [],
            emptyPasswordAccounts: [],
            passwordAccounts: [],
            keyAccounts: [{ name: "root", keys: 1 }],
            administrators: [],
        },
        listening: [
            // The runtime's proxy serves web traffic; the private network's WireGuard runs in the kernel.
            { protocol: "tcp", address: "0.0.0.0", port: 80, processes: ["fastploy-proxy"], scope: "public" },
            { protocol: "tcp", address: "0.0.0.0", port: 443, processes: ["fastploy-proxy"], scope: "public" },
            { protocol: "udp", address: "0.0.0.0", port: 51820, processes: [], scope: "public" },
            { protocol: "udp", address: "127.0.0.53", port: 53, processes: ["systemd-resolve"], scope: "local" },
        ],
        firewall: { nftablesTables: ["inet fastploy", "inet fastploy_access"], ufwActive: false },
        sysctl: Object.fromEntries(Object.entries(HARDENED_SYSCTLS).map(([name, values]) => [name, values[0]])),
        fileModes: { "/etc/passwd": "0644", "/etc/shadow": "0640" },
        timeSynchronized: true,
        rootDiskUsedPercent: 20,
        failedUnits: [],
        errors: [],
    };
}

/** `report` as the Agent sends it over HTTP and as the `facts` JSON column stores it: Dates become ISO strings. */
export function securityReportAsJson(report: ServerSecurityReport): Prisma.InputJsonObject {
    // JSON on purpose: structuredClone would keep the Date objects the test must turn into strings.
    return JSON.parse(JSON.stringify(report));
}
